import { invalidateWeekOverview } from '@/lib/services/weekOverviewCache';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { db } from '@/db';
import {
  shorthandObservations,
  slackMessageFeedback,
  slackMessages,
  status,
  statusSupersessions,
  users,
} from '@/db/schema';
import { inspectSlackEvent } from './events';
import {
  descriptionRows,
  extractAttendance,
  statusRows,
  slackMentionIds,
  validateContextualExtraction,
} from './extraction';
import { AttendanceContextPendingError, loadAttendanceContext } from './attendance-context';
import { createSlackAiUsageRecorder } from './ai-usage';
import { recordSlackMessageProcessing } from './message-processing';
import {
  forgetShorthandObservation,
  learningThreshold,
  readLearnedShorthand,
  recordShorthandObservation,
  templateFromExtraction,
} from './learned-shorthand';
import { statusEmoji } from '@/lib/status/emoji';
import { readAffectedUserIds } from '@/lib/status/refresh';
import { broadcastStatusUpdated } from '@/lib/status/broadcast';
import { markEchoDeletedInSlack, syncUserEchoes } from '@/lib/services/echoService';
import { reportError, reportEvent } from '@/lib/observability';

const MAX_REVIEW_TEXT_LENGTH = 12000;
/** Lease duration held by a worker while extracting and committing a pending inbox row. */
export const CLAIM_LEASE_MS = 120_000;
/** Maximum due rows processed in one scheduled sweeper invocation. */
export const SWEEPER_BATCH_SIZE = 10;
/** Stop claiming new rows once this much time has elapsed, staying safely under maxDuration (60s). */
export const SWEEPER_TIME_BUDGET_MS = 35_000;

export type ProcessSlackInboxOptions = {
  timeBudgetMs?: number;
  now?: () => number;
};

function retainedReviewText(text: string | null | undefined) {
  return text ? text.slice(0, MAX_REVIEW_TEXT_LENGTH) : null;
}

/** Edit the person's posted Echoes after a Slack Declaration replaced some of their days. */
async function syncEchoesQuietly(userId: string) {
  try {
    await syncUserEchoes(userId);
  } catch (error) {
    // The scheduled Echo job retries; an import never fails because of an Echo.
    reportError(error, { event: 'echo_sync', outcome: 'failed', userId });
  }
}

export async function enqueueSlackEvent(input: unknown) {
  const inspected = inspectSlackEvent(
    input,
    process.env.SLACK_TEAM_ID ?? '',
    process.env.SLACK_CHANNEL_ID ?? ''
  );
  if (!inspected.event) return { outcome: 'ignored' as const, reason: inspected.reason };
  const event = inspected.event;
  // Someone deleted an Echo in Slack. It was never a Declaration, so nothing else changes.
  if (event.state === 'deleted' && (await markEchoDeletedInSlack(event.channelId, event.messageTs)))
    return { outcome: 'ignored' as const, reason: 'echo_deleted' as const };
  const { changed, statusChanged } = await db.transaction(async (tx) => {
    // Serialize intake with historical apply and live worker commits. Deletions may
    // omit their author, so recover the mapping before updating the tombstone.
    const author =
      event.slackUserId ??
      (
        await tx
          .select({ author: slackMessages.slackUserId })
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, event.messageKey))
          .limit(1)
      )[0]?.author;
    if (author)
      await tx
        .select({ id: users.userId })
        .from(users)
        .where(and(eq(users.slackTeamId, event.teamId), eq(users.slackUserId, author)))
        .for('update');
    const [changed] = await tx
      .insert(slackMessages)
      .values({
        ...event,
        reviewText: event.state === 'deleted' ? null : retainedReviewText(event.text),
        convertedToStatus: null,
        processedAt: event.state === 'deleted' ? new Date() : null,
        outcome: event.state === 'deleted' ? { reason: 'deleted' } : null,
        receivedAt: new Date(),
        nextAttemptAt: new Date(),
      })
      .onConflictDoUpdate({
        target: slackMessages.messageKey,
        set: {
          ...event,
          reviewText: event.state === 'deleted' ? null : retainedReviewText(event.text),
          convertedToStatus: null,
          processedAt: event.state === 'deleted' ? new Date() : null,
          outcome: event.state === 'deleted' ? { reason: 'deleted' } : null,
          attempts: 0,
          receivedAt: new Date(),
          nextAttemptAt: new Date(),
        },
        // Slack ts values are decimal strings. Numeric comparison handles out-of-order events.
        setWhere: sql`${slackMessages.revision}::numeric < ${event.revision}::numeric`,
      })
      .returning({ key: slackMessages.messageKey });
    let statusChanged = false;
    if (changed) {
      // Only explicit deletion withdraws valid status before re-extraction.
      if (event.state === 'deleted') {
        const deleted = await tx
          .delete(status)
          .where(eq(status.sourceMessageKey, event.messageKey))
          .returning({ userId: status.userID });
        statusChanged = deleted.length > 0;
        if (statusChanged)
          await tx
            .update(slackMessages)
            .set({
              outcome: {
                reason: 'deleted',
                affectedUserIds: [...new Set(deleted.map((row) => row.userId))],
              },
            })
            .where(eq(slackMessages.messageKey, event.messageKey));
        await tx
          .delete(slackMessageFeedback)
          .where(eq(slackMessageFeedback.messageKey, event.messageKey));
        await tx
          .delete(shorthandObservations)
          .where(eq(shorthandObservations.messageKey, event.messageKey));
      }
      if (event.text && event.text.length > 12000) {
        await tx
          .update(slackMessages)
          .set({
            text: null,
            state: 'review',
            convertedToStatus: false,
            processedAt: new Date(),
            outcome: { reason: 'unsupported', failureReason: null },
          })
          .where(eq(slackMessages.messageKey, event.messageKey));
      }
    }
    return { changed: Boolean(changed), statusChanged };
  });
  if (statusChanged) invalidateWeekOverview();
  // Echo edits after a Slack deletion wait for the Echo job, so Slack is acknowledged promptly.
  return {
    outcome: !changed
      ? ('duplicate_or_stale' as const)
      : event.state === 'deleted'
        ? ('deleted' as const)
        : event.text && event.text.length > 12000
          ? ('review' as const)
          : ('queued' as const),
    messageKey: event.messageKey,
    revision: event.revision,
  };
}

export async function cleanupExpiredSlackMessages(now = new Date()) {
  // Also called by daily directory maintenance when there are no new messages.
  const expired =
    (await db
      .update(slackMessages)
      .set({
        text: null,
        state: 'review',
        convertedToStatus: false,
        processedAt: now,
        outcome: { reason: 'processing_expired', failureReason: 'processing_expired' },
      })
      .where(
        and(
          eq(slackMessages.state, 'pending'),
          lte(slackMessages.receivedAt, new Date(now.getTime() - 86400000))
        )
      )
      .returning({
        messageKey: slackMessages.messageKey,
        revision: slackMessages.revision,
        attempts: slackMessages.attempts,
      })) ?? [];
  for (const row of expired) {
    reportEvent(
      'slack_inbox_gave_up',
      {
        messageKey: row.messageKey,
        revision: row.revision,
        outcome: 'review',
        reason: 'processing_expired',
        attempts: row.attempts,
      },
      { level: 'error' }
    );
  }
  return expired.length;
}

export async function processSlackInbox(
  limit = 2,
  messageKey?: string,
  revision?: string,
  options: ProcessSlackInboxOptions = {}
) {
  const clock = options.now ?? Date.now;
  const startedAt = clock();
  await cleanupExpiredSlackMessages(new Date(clock()));
  const affectedUserIds = new Set<string>();
  const counts = { applied: 0, review: 0, ignored: 0, retried: 0, superseded: 0 };
  for (let i = 0; i < limit; i++) {
    if (options.timeBudgetMs !== undefined && clock() - startedAt >= options.timeBudgetMs) break;
    let exhaustedCandidate: typeof slackMessages.$inferSelect | null = null;
    const job = await db.transaction(async (tx) => {
      const claimNow = new Date(clock());
      const [candidate] = await tx
        .select()
        .from(slackMessages)
        .where(
          and(
            eq(slackMessages.state, 'pending'),
            lte(slackMessages.nextAttemptAt, claimNow),
            messageKey ? eq(slackMessages.messageKey, messageKey) : undefined,
            revision ? eq(slackMessages.revision, revision) : undefined
          )
        )
        .orderBy(slackMessages.nextAttemptAt, slackMessages.receivedAt)
        .limit(1)
        .for('update', { skipLocked: true });
      if (!candidate) return null;
      if (candidate.attempts >= 5) {
        // A killed process may never reach the catch block. Bound those attempts too.
        await tx
          .update(slackMessages)
          .set({
            state: 'review',
            text: null,
            convertedToStatus: false,
            processedAt: claimNow,
            outcome: { reason: 'processing_failed', failureReason: 'processing_failed' },
          })
          .where(eq(slackMessages.messageKey, candidate.messageKey));
        exhaustedCandidate = candidate;
        return null;
      }
      await tx
        .update(slackMessages)
        .set({
          nextAttemptAt: new Date(claimNow.getTime() + CLAIM_LEASE_MS),
          attempts: candidate.attempts + 1,
        })
        .where(eq(slackMessages.messageKey, candidate.messageKey));
      return candidate;
    });
    if (exhaustedCandidate) {
      const gaveUp: typeof slackMessages.$inferSelect = exhaustedCandidate;
      counts.review++;
      reportEvent(
        'slack_inbox_gave_up',
        {
          messageKey: gaveUp.messageKey,
          revision: gaveUp.revision,
          outcome: 'review',
          reason: 'processing_failed',
          attempts: gaveUp.attempts,
        },
        { level: 'error' }
      );
      continue;
    }
    if (!job) break;
    let failureReason = 'identity_lookup_failed';
    try {
      const [user] = await db
        .select({ id: users.userId })
        .from(users)
        .where(
          and(
            eq(users.slackTeamId, job.teamId),
            eq(users.slackUserId, job.slackUserId ?? ''),
            eq(users.slackDeactivated, false)
          )
        )
        .limit(1);
      // Directory sync can catch up before the next retry; never guess identity from names.
      if (!user) {
        failureReason = 'unmapped_user';
        throw new Error('Unmapped Slack user');
      }
      failureReason = process.env.AI_GATEWAY_API_KEY?.trim()
        ? 'extraction_failed'
        : 'gateway_key_missing';
      const messageInstant = new Date(Number(job.messageTs) * 1000);
      const context = await loadAttendanceContext(job, user.id);
      // A learned shorthand answers its whole phrase without an AI request.
      const mentionIds = slackMentionIds(job.text ?? '');
      const learned =
        context.entries.length || mentionIds.length
          ? { phrase: null, learnedShorthandId: null, template: null, extraction: null }
          : await readLearnedShorthand(job, job.text ?? '', messageInstant);
      let extraction =
        learned.extraction ??
        (await extractAttendance(
          job.text ?? '',
          messageInstant,
          createSlackAiUsageRecorder({
            messageKey: job.messageKey,
            revision: job.revision,
            teamId: job.teamId,
            channelId: job.channelId,
          }),
          context.entries
        ));
      if (context.entries.length) {
        try {
          extraction = validateContextualExtraction(
            { ...extraction, replaces: extraction.replaces ?? [] },
            messageInstant,
            job.text ?? '',
            context.entries
          );
        } catch {
          extraction = { decision: 'review', reason: 'unsupported', intervals: [] };
        }
      } else if (extraction.replaces?.length) {
        extraction = { decision: 'review', reason: 'unsupported', intervals: [] };
      }
      const template =
        learned.template ??
        (learned.phrase ? templateFromExtraction(extraction, messageInstant) : null);
      const rows =
        extraction.decision === 'apply'
          ? statusRows(extraction)
          : context.entries.length
            ? []
            : descriptionRows(extraction, job.text ?? '', messageInstant);
      // Resolve a bounded set of explicit Slack identities, never model-generated names.
      const recipients = mentionIds.length
        ? await db
            .select({ id: users.userId, slackId: users.slackUserId })
            .from(users)
            .where(
              and(
                eq(users.slackTeamId, job.teamId),
                inArray(users.slackUserId, mentionIds),
                eq(users.slackDeactivated, false)
              )
            )
        : [];
      const hasRows = rows.length > 0;
      failureReason = 'status_write_failed';
      const applied = await db.transaction(async (tx) => {
        // Serialize commits for one author, then re-read the bounded context. A model
        // result based on a changed/deleted source must be retried, never applied stale.
        await tx
          .select({ id: users.userId })
          .from(users)
          .where(eq(users.userId, user.id))
          .for('update');
        const [current] = await tx
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, job.messageKey))
          .for('update');
        if (!current || current.revision !== job.revision || current.state !== 'pending')
          return false;
        const currentContext = await loadAttendanceContext(job, user.id, tx);
        if (JSON.stringify(currentContext) !== JSON.stringify(context))
          throw new AttendanceContextPendingError(
            'Earlier announcements changed during extraction'
          );
        let changedUsers: string[] = [];
        if (hasRows) {
          const removed = await tx
            .delete(status)
            .where(eq(status.sourceMessageKey, job.messageKey))
            .returning({ userID: status.userID });
          const inserted = await tx
            .insert(status)
            .values(
              rows.flatMap((row, index) => {
                const selected =
                  extraction.decision === 'apply'
                    ? (extraction.intervals[index]?.mentionedUserIds ?? [])
                    : [];
                const userIds = new Set([
                  user.id,
                  ...recipients
                    .filter(
                      (recipient) => recipient.slackId && selected.includes(recipient.slackId)
                    )
                    .map((recipient) => recipient.id),
                ]);
                return [...userIds].map((userID) => ({
                  ...row,
                  emoji: statusEmoji(row.status, job.text),
                  userID,
                  sourceMessageKey: job.messageKey,
                  createdAt: new Date(Number(job.revision) * 1000).toISOString(),
                  announcedAt: new Date(Number(job.revision) * 1000),
                }));
              })
            )
            .returning({ id: status.id, userID: status.userID });
          changedUsers = [...new Set([...removed, ...inserted].map((row) => row.userID))];
          const directTargets = (extraction.replaces ?? []).flatMap((id) => context.sourceIds[id]);
          // A correction of a correction inherits its ancestors. Deleting the
          // intermediate message must not resurrect a plan the latest one replaced.
          const ancestors = directTargets.length
            ? await tx
                .select({ id: statusSupersessions.targetStatusId })
                .from(statusSupersessions)
                .where(inArray(statusSupersessions.replacementStatusId, directTargets))
            : [];
          const targets = [...new Set([...directTargets, ...ancestors.map((row) => row.id)])];
          if (targets.length)
            await tx.insert(statusSupersessions).values(
              inserted
                .filter((replacement) => replacement.userID === user.id)
                .flatMap((replacement) =>
                  targets.map((targetStatusId) => ({
                    targetStatusId,
                    replacementStatusId: replacement.id,
                  }))
                )
            );
        }
        await tx
          .update(slackMessages)
          .set({
            text: null,
            reviewText: rows.some((row) => row.status !== null) ? null : job.text,
            state: hasRows ? 'applied' : extraction.decision === 'ignore' ? 'ignored' : 'review',
            convertedToStatus: rows.some((row) => row.status !== null),
            processedAt: new Date(),
            outcome: {
              reason: extraction.reason,
              ...(hasRows && { affectedUserIds: changedUsers }),
            },
          })
          .where(eq(slackMessages.messageKey, job.messageKey));
        // Count only the revision that actually committed. Edits retain the first handling time.
        await recordSlackMessageProcessing(tx, job);
        // Recorded with the committed revision, so retries and reprocessing replace the evidence.
        if (learned.phrase && template)
          await recordShorthandObservation(
            tx,
            {
              messageKey: job.messageKey,
              revision: job.revision,
              teamId: job.teamId,
              channelId: job.channelId,
              phrase: learned.phrase,
              template,
              learnedShorthandId: learned.learnedShorthandId,
            },
            learningThreshold()
          );
        else await forgetShorthandObservation(tx, job.messageKey);
        return changedUsers;
      });
      if (!applied) counts.superseded++;
      else if (hasRows) {
        for (const id of applied) affectedUserIds.add(id);
        counts.applied++;
        await syncEchoesQuietly(user.id);
      } else if (extraction.decision === 'review') counts.review++;
      else counts.ignored++;
      reportEvent('slack_processing', {
        messageKey: job.messageKey,
        revision: job.revision,
        outcome: applied ? (hasRows ? 'apply' : extraction.decision) : 'superseded',
        reason: extraction.reason,
      });
    } catch (error) {
      if (error instanceof AttendanceContextPendingError) {
        await db
          .update(slackMessages)
          .set({
            attempts: job.attempts,
            nextAttemptAt: new Date(clock() + 10000),
          })
          .where(
            and(
              eq(slackMessages.messageKey, job.messageKey),
              eq(slackMessages.revision, job.revision),
              eq(slackMessages.state, 'pending')
            )
          );
        counts.retried++;
        continue;
      }
      const exhausted = job.attempts >= 4;
      const failNow = clock();
      await db
        .update(slackMessages)
        .set({
          state: exhausted ? 'review' : 'pending',
          ...(exhausted
            ? {
                text: null,
                convertedToStatus: false,
                processedAt: new Date(failNow),
                outcome: { reason: 'processing_failed', failureReason },
              }
            : {}),
          nextAttemptAt: new Date(failNow + Math.min(3600000, 60000 * 2 ** job.attempts)),
        })
        .where(
          and(
            eq(slackMessages.messageKey, job.messageKey),
            eq(slackMessages.revision, job.revision),
            eq(slackMessages.state, 'pending')
          )
        );
      if (exhausted) {
        counts.review++;
        reportError(error, {
          event: 'slack_inbox_gave_up',
          messageKey: job.messageKey,
          revision: job.revision,
          outcome: 'review',
          reason: failureReason,
          attempt: job.attempts + 1,
        });
      } else {
        counts.retried++;
        reportEvent(
          'slack_processing',
          {
            messageKey: job.messageKey,
            revision: job.revision,
            outcome: 'retry',
            reason: failureReason,
            attempt: job.attempts + 1,
          },
          { level: 'warn', sendToSentry: false }
        );
      }
    }
  }
  if (counts.applied) {
    invalidateWeekOverview();
    // A failed broadcast must not turn a successfully committed import into a retry.
    try {
      await broadcastStatusUpdated([...affectedUserIds]);
    } catch {
      /* The dashboard also refreshes periodically. */
    }
  }
  return counts;
}

export class SlackMessagePendingError extends Error {
  constructor(public readonly afterSeconds: number) {
    super('Slack message is still pending');
    this.name = 'SlackMessagePendingError';
  }
}

export async function processQueuedSlackMessage(messageKey: string, revision: string) {
  const counts = await processSlackInbox(1, messageKey, revision);
  const [job] = await db
    .select({
      outcome: slackMessages.outcome,
      state: slackMessages.state,
      revision: slackMessages.revision,
      nextAttemptAt: slackMessages.nextAttemptAt,
    })
    .from(slackMessages)
    .where(eq(slackMessages.messageKey, messageKey));
  if (!job || job.revision !== revision) return;
  if (job.state === 'pending') {
    // A retry/backoff or another worker's lease is not successful completion.
    // Throw so Vercel Queues retains the delivery until the database job is terminal.
    throw new SlackMessagePendingError(
      Math.max(1, Math.ceil((job.nextAttemptAt.getTime() - Date.now()) / 1000))
    );
  }
  if (job.state === 'deleted' || (job.state === 'applied' && !counts.applied)) {
    // Repeat invalidation on queue retries before notifying open browsers.
    invalidateWeekOverview();
    await broadcastStatusUpdated(readAffectedUserIds(job.outcome));
  }
}
