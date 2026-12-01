import { randomUUID } from 'node:crypto';
import { slackEchoWritesEnabled } from '@/lib/slack/import-mode';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or } from 'drizzle-orm';
import { db } from '@/db';
import { status, statusEchoes, users } from '@/db/schema';
import type { Status } from '@/db/types';
import {
  findSlackMessageByMetadata,
  postSlackMessage,
  SlackApiError,
  SlackRateLimitError,
  updateSlackMessage,
} from '@/lib/slack/client';
import { isSandbox, SANDBOX_TEAM_ID } from '@/lib/sandbox/enabled';
import { sandboxTs } from '@/lib/sandbox/envelope';
import { copenhagenDate } from '@/lib/status/active';
import {
  echoContent,
  echoDueAt,
  echoPostDay,
  isEchoCancelled,
  isEchoDue,
  isEchoExpired,
  renderEcho,
  replacedEchoDays,
} from '@/lib/status/echo';
import { addDays } from '@/lib/status/week';
import { visibleStatusCondition } from '@/lib/status/visible';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type EchoRow = typeof statusEchoes.$inferSelect;

/**
 * Slack metadata event_type attached to posted Echoes. Slack restricts event_type to ASCII
 * `[a-zA-Z0-9_-]+` (and silently drops metadata with non-ASCII characters), so we use `work_echo`.
 */
export const ECHO_METADATA_EVENT_TYPE = 'work_echo';

/** Stop starting new Slack calls well before Vercel's 60 s maxDuration on /api/echoes. */
export const DEFAULT_TIME_BUDGET_MS = 45_000;

/**
 * How long a `posting` claim remains exclusive to the worker that made it before another run
 * reconciles it against channel history (well above the 10 s Slack fetch timeout and 60 s route
 * duration).
 */
export const STALE_CLAIM_MS = 2 * 60_000;

/** Where Echoes go: Slack in deployments, nowhere in the Local Sandbox. */
export type EchoTransport = {
  post(input: {
    channel: string;
    text: string;
    username: string;
    iconUrl: string | null;
    metadata: {
      event_type: typeof ECHO_METADATA_EVENT_TYPE;
      event_payload: { echoId: number; nonce: string };
    };
  }): Promise<{ channel: string; ts: string }>;
  update(input: { channel: string; ts: string; text: string }): Promise<void>;
  /**
   * Look up a previously attempted Echo in channel history by its nonce. Omit only when the
   * transport cannot inspect history; unknown outcomes will then fail safely rather than repost.
   */
  findPosted?(input: {
    channel: string;
    oldest: Date;
    echoId: number;
    nonce: string;
  }): Promise<{ channel: string; ts: string; text?: string } | null>;
};

export const slackEchoTransport: EchoTransport = {
  post: postSlackMessage,
  update: updateSlackMessage,
  findPosted: ({ channel, oldest, echoId, nonce }) =>
    findSlackMessageByMetadata({
      channel,
      oldest,
      eventType: ECHO_METADATA_EVENT_TYPE,
      match: (payload) =>
        (payload.echoId === echoId || payload.echoId === String(echoId)) &&
        payload.nonce === nonce,
    }),
};

/** Sandbox Echoes live only in the database and on the /sandbox page (ADR 0001). */
export const sandboxEchoTransport: EchoTransport = {
  async post({ channel }) {
    return { channel, ts: sandboxTs() };
  },
  async update() {},
  async findPosted() {
    return null;
  },
};

export const defaultEchoTransport = () => (isSandbox() ? sandboxEchoTransport : slackEchoTransport);

const RETRY_DELAY_MS = 5 * 60_000;
// Subtract a small buffer from claimedAt when calling conversations.history so minor clock skew
// between Vercel and Slack cannot hide a message that was posted.
const HISTORY_CLOCK_SKEW_MS = 60_000;
const AMBIGUOUS_POST_ERRORS = new Set([
  'internal_error',
  'fatal_error',
  'service_unavailable',
  'request_timeout',
]);
const PERMANENT_HISTORY_ERRORS = new Set([
  'missing_scope',
  'not_in_channel',
  'channel_not_found',
  'invalid_auth',
  'account_inactive',
  'token_revoked',
  'is_archived',
]);

function retryDelay(error: unknown) {
  return error instanceof SlackRateLimitError ? error.retryAfter * 1000 : RETRY_DELAY_MS;
}

function isTimeoutError(error: unknown) {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function errorCode(error: unknown) {
  if (error instanceof SlackApiError) return error.errorCode ?? 'slack_error';
  if (isTimeoutError(error)) return 'post_timeout';
  return error instanceof Error && error.message.startsWith('Missing required Slack configuration')
    ? 'missing_configuration'
    : 'post_failed';
}

/**
 * True only when Slack definitely did not post the message (rate limit, explicit non-5xx
 * non-ambiguous Slack `ok: false` rejection, or missing config before calling Slack). Timeouts,
 * network errors, 5xx responses, malformed responses, and ambiguous server errors are unknown
 * outcomes and must be reconciled against channel history before retrying.
 */
function isDefinitePostFailure(error: unknown) {
  if (error instanceof SlackRateLimitError) return true;
  if (error instanceof SlackApiError) {
    return (
      Boolean(error.errorCode) &&
      (error.status === undefined || error.status < 500) &&
      !AMBIGUOUS_POST_ERRORS.has(error.errorCode!)
    );
  }
  return error instanceof Error && error.message.startsWith('Missing required Slack configuration');
}

function isPermanentHistoryError(error: unknown) {
  if (error instanceof SlackApiError) {
    return Boolean(error.errorCode && PERMANENT_HISTORY_ERRORS.has(error.errorCode));
  }
  return error instanceof Error && error.message.startsWith('Missing required Slack configuration');
}

const statusesOf = (executor: typeof db | Transaction, userId: string) =>
  executor
    .select()
    .from(status)
    .where(and(eq(status.userID, userId), visibleStatusCondition()));

/**
 * Schedule the Echo of a Declaration the person just made about themselves, in the transaction
 * that saves it. Nothing is scheduled for statuses that are never echoed or name no weekday.
 */
export async function scheduleEcho(tx: Transaction, declaration: Status, savedAt: Date) {
  if (!slackEchoWritesEnabled()) return null;
  const content = echoContent(declaration);
  const postOn = content && echoPostDay(declaration, savedAt);
  if (!content || !postOn) return null;
  const [echo] = await tx
    .insert(statusEchoes)
    .values({
      ...content,
      statusId: declaration.id,
      userId: declaration.userID,
      postOn,
      nextAttemptAt: savedAt,
      createdAt: savedAt,
    })
    .onConflictDoNothing()
    .returning({ id: statusEchoes.id, postOn: statusEchoes.postOn });
  return echo ?? null;
}

export type EchoJobCounts = {
  posted: number;
  retrying: number;
  updated: number;
  failed: number;
  withdrawn: number;
};

/**
 * The 07:00 job. Reconciles stale in-flight posts against channel history, settles Echoes whose
 * day ended unposted, claims and posts today's due Echoes outside any DB transaction, and edits
 * posted Echoes whose days were replaced or whose Declaration was removed. Safe to run repeatedly
 * and concurrently: an Echo is claimed before posting and reconciled by nonce before any retry.
 */
export async function runEchoJob({
  now = new Date(),
  force = false,
  userId,
  transport = defaultEchoTransport(),
  timeBudgetMs = DEFAULT_TIME_BUDGET_MS,
  staleClaimMs = STALE_CLAIM_MS,
  elapsedMs,
}: {
  now?: Date;
  /** Post today's Echoes before 07:00. Only the Local Sandbox uses this. */
  force?: boolean;
  /** Limit the run to one person, after they changed their attendance. */
  userId?: string;
  transport?: EchoTransport;
  /** Stop starting new Slack calls once this many milliseconds have elapsed. */
  timeBudgetMs?: number;
  /** How long a `posting` claim remains exclusive before another run reconciles it. */
  staleClaimMs?: number;
  /** Injectable elapsed-time clock (ms since run start) for deterministic testing. */
  elapsedMs?: () => number;
} = {}): Promise<EchoJobCounts> {
  const counts: EchoJobCounts = { posted: 0, retrying: 0, updated: 0, failed: 0, withdrawn: 0 };
  if (!slackEchoWritesEnabled()) return counts;
  const startedAt = Date.now();
  const hasBudget = () => (elapsedMs ? elapsedMs() : Date.now() - startedAt) < timeBudgetMs;
  const today = copenhagenDate(now);
  const forUser = userId ? eq(statusEchoes.userId, userId) : undefined;

  const staleCutoff = new Date(now.getTime() - staleClaimMs);
  const inFlight = await db
    .select({ id: statusEchoes.id })
    .from(statusEchoes)
    .where(
      and(
        eq(statusEchoes.state, 'posting'),
        lte(statusEchoes.nextAttemptAt, now),
        or(isNull(statusEchoes.claimedAt), lte(statusEchoes.claimedAt, staleCutoff)),
        forUser
      )
    )
    .orderBy(statusEchoes.id);
  for (const { id } of inFlight) {
    if (!hasBudget()) break;
    const outcome = await reconcilePostingEcho(id, { now, today, staleClaimMs, transport });
    if (outcome) counts[outcome]++;
  }

  const expired = await db
    .select({ id: statusEchoes.id })
    .from(statusEchoes)
    .where(and(eq(statusEchoes.state, 'scheduled'), lt(statusEchoes.postOn, today), forUser));
  for (const { id } of expired) {
    const outcome = await settleExpired(id, now);
    if (outcome) counts[outcome]++;
  }

  if (hasBudget() && (force || now >= echoDueAt(today))) {
    const due = await db
      .select({ id: statusEchoes.id })
      .from(statusEchoes)
      .where(
        and(
          eq(statusEchoes.state, 'scheduled'),
          eq(statusEchoes.postOn, today),
          isNotNull(statusEchoes.statusId),
          lte(statusEchoes.nextAttemptAt, now),
          forUser
        )
      )
      .orderBy(statusEchoes.id);
    for (const { id } of due) {
      if (!hasBudget()) break;
      const outcome = await postEcho(id, { now, force, staleClaimMs, transport });
      if (outcome) counts[outcome]++;
    }
  }

  if (hasBudget()) {
    const posted = await db
      .select({ id: statusEchoes.id })
      .from(statusEchoes)
      .where(
        and(
          eq(statusEchoes.state, 'posted'),
          isNull(statusEchoes.deletedInSlackAt),
          // A removal on an Echo's last day still reaches Slack if that edit had to wait a day.
          gte(statusEchoes.toDate, addDays(today, -1)),
          forUser
        )
      )
      .orderBy(statusEchoes.id);
    for (const { id } of posted) {
      if (!hasBudget()) break;
      if (await syncPostedEcho(id, { now, transport })) counts.updated++;
    }
  }
  return counts;
}

/** Bring one person's Echoes up to date right after they changed their attendance. */
export function syncUserEchoes(userId: string, options: { transport?: EchoTransport } = {}) {
  return runEchoJob({ userId, ...options });
}

async function lockEcho(tx: Transaction, id: number) {
  // Skip rows another short transaction currently holds.
  const [echo] = await tx
    .select()
    .from(statusEchoes)
    .where(eq(statusEchoes.id, id))
    .for('update', { skipLocked: true });
  return echo;
}

async function settleUnverifiablePosting(tx: Transaction, echo: EchoRow, reason: string) {
  const statuses = await statusesOf(tx, echo.userId);
  const state = isEchoCancelled(echo, replacedEchoDays(echo, echo.statusId, statuses))
    ? ('withdrawn' as const)
    : ('failed' as const);
  await tx
    .update(statusEchoes)
    .set({ state, lastError: reason })
    .where(eq(statusEchoes.id, echo.id));
  console.warn('echo_reconcile', { echoId: echo.id, outcome: state, reason });
  return state;
}

async function reconcilePostingEcho(
  id: number,
  {
    now,
    today,
    staleClaimMs,
    transport,
  }: { now: Date; today: string; staleClaimMs: number; transport: EchoTransport }
): Promise<'posted' | 'retrying' | 'failed' | 'withdrawn' | null> {
  const staleCutoff = new Date(now.getTime() - staleClaimMs);
  const claim = await db.transaction(async (tx) => {
    const echo = await lockEcho(tx, id);
    if (!echo || echo.state !== 'posting' || echo.nextAttemptAt > now) return null;
    if (echo.claimedAt && echo.claimedAt > staleCutoff) return null;
    if (!echo.postNonce || !echo.claimedAt || !echo.channelId) {
      return {
        kind: 'settled' as const,
        outcome: await settleUnverifiablePosting(tx, echo, 'unverifiable_claim'),
      };
    }
    // Lease the reconciliation check so concurrent runs do not scan Slack history twice.
    await tx
      .update(statusEchoes)
      .set({ nextAttemptAt: new Date(now.getTime() + staleClaimMs) })
      .where(eq(statusEchoes.id, id));
    return {
      kind: 'check' as const,
      channelId: echo.channelId,
      claimedAt: echo.claimedAt,
      postNonce: echo.postNonce,
      postOn: echo.postOn,
    };
  });
  if (!claim) return null;
  if (claim.kind === 'settled') return claim.outcome;
  if (!slackEchoWritesEnabled()) return null;

  if (!transport.findPosted) {
    // Cannot verify whether Slack received the message; prefer a missed Echo over a duplicate.
    return db.transaction(async (tx) => {
      const echo = await lockEcho(tx, id);
      if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return null;
      return settleUnverifiablePosting(tx, echo, 'history_unavailable');
    });
  }

  let found: { channel: string; ts: string; text?: string } | null;
  try {
    found = await transport.findPosted({
      channel: claim.channelId,
      oldest: new Date(Math.max(0, claim.claimedAt.getTime() - HISTORY_CLOCK_SKEW_MS)),
      echoId: id,
      nonce: claim.postNonce,
    });
  } catch (error) {
    const code = errorCode(error);
    const giveUp =
      isPermanentHistoryError(error) ||
      (isEchoExpired(claim.postOn, now) && claim.postOn < addDays(today, -1));
    return db.transaction(async (tx) => {
      const echo = await lockEcho(tx, id);
      if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return null;
      if (giveUp) return settleUnverifiablePosting(tx, echo, code);
      console.warn('echo_reconcile', { echoId: id, outcome: 'retry', reason: code });
      await tx
        .update(statusEchoes)
        .set({
          lastError: code,
          nextAttemptAt: new Date(now.getTime() + Math.max(staleClaimMs, retryDelay(error))),
        })
        .where(eq(statusEchoes.id, id));
      return 'retrying' as const;
    });
  }

  if (found) {
    return db.transaction(async (tx) => {
      const echo = await lockEcho(tx, id);
      if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return null;
      await tx
        .update(statusEchoes)
        .set({
          state: 'posted',
          channelId: found.channel,
          ts: found.ts,
          postedText: echo.claimedText ?? found.text ?? '',
          postedAt: echo.claimedAt ?? now,
          lastError: null,
        })
        .where(eq(statusEchoes.id, id));
      console.info('echo_reconcile', { echoId: id, outcome: 'adopted' });
      return 'posted' as const;
    });
  }

  // Confirmed absent from channel history: return to scheduled so this run can expire or retry it.
  await db.transaction(async (tx) => {
    const echo = await lockEcho(tx, id);
    if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return;
    await tx
      .update(statusEchoes)
      .set({
        state: 'scheduled',
        claimedAt: null,
        postNonce: null,
        claimedText: null,
        channelId: null,
        nextAttemptAt: now,
      })
      .where(eq(statusEchoes.id, id));
    console.info('echo_reconcile', { echoId: id, outcome: 'rescheduled' });
  });
  return null;
}

async function settleExpired(id: number, now: Date) {
  return db.transaction(async (tx) => {
    const echo = await lockEcho(tx, id);
    if (!echo || echo.state !== 'scheduled' || !isEchoExpired(echo.postOn, now)) return null;
    const statuses = await statusesOf(tx, echo.userId);
    // Only an Echo that still had something to announce counts as not posted.
    const state = isEchoCancelled(echo, replacedEchoDays(echo, echo.statusId, statuses))
      ? ('withdrawn' as const)
      : ('failed' as const);
    await tx.update(statusEchoes).set({ state }).where(eq(statusEchoes.id, id));
    return state;
  });
}

async function postEcho(
  id: number,
  {
    now,
    force,
    staleClaimMs,
    transport,
  }: { now: Date; force: boolean; staleClaimMs: number; transport: EchoTransport }
): Promise<'posted' | 'retrying' | null> {
  // Phase 1: short transaction to claim the row and release the DB connection before calling Slack.
  const claim = await db.transaction(async (tx) => {
    const echo = await lockEcho(tx, id);
    if (
      !echo ||
      echo.state !== 'scheduled' ||
      echo.statusId === null ||
      echo.nextAttemptAt > now ||
      !isEchoDue(echo.postOn, now, force)
    )
      return null;
    const statuses = await statusesOf(tx, echo.userId);
    const replaced = replacedEchoDays(echo, echo.statusId, statuses);
    // Everything was replaced before the Echo's day: there is nothing left to announce.
    if (isEchoCancelled(echo, replaced)) return null;
    const channel = process.env.SLACK_CHANNEL_ID?.trim();
    if (!channel) {
      console.warn('echo_post', { echoId: id, outcome: 'retry', reason: 'missing_configuration' });
      await tx
        .update(statusEchoes)
        .set({
          attempts: echo.attempts + 1,
          lastError: 'missing_configuration',
          nextAttemptAt: new Date(now.getTime() + RETRY_DELAY_MS),
        })
        .where(eq(statusEchoes.id, id));
      return { kind: 'retrying' as const };
    }
    const [person] = await tx
      .select({
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        profilePicture: users.profilePicture,
      })
      .from(users)
      .where(eq(users.userId, echo.userId));
    const text = renderEcho(echo, replaced);
    const postNonce = randomUUID();
    await tx
      .update(statusEchoes)
      .set({
        state: 'posting',
        claimedAt: now,
        postNonce,
        claimedText: text,
        channelId: channel,
        attempts: echo.attempts + 1,
        nextAttemptAt: new Date(now.getTime() + staleClaimMs),
      })
      .where(eq(statusEchoes.id, id));
    return {
      kind: 'claimed' as const,
      channel,
      text,
      username: echoUsername(person),
      iconUrl: echoIconUrl(person?.profilePicture),
      postNonce,
    };
  });
  if (!claim) return null;
  if (claim.kind === 'retrying') return 'retrying';

  // Phase 2: post outside any DB transaction, tagging the message with its nonce for reconciliation.
  if (!slackEchoWritesEnabled()) {
    await db.transaction(async (tx) => {
      const echo = await lockEcho(tx, id);
      if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return;
      await tx
        .update(statusEchoes)
        .set({
          state: 'scheduled',
          claimedAt: null,
          postNonce: null,
          claimedText: null,
          channelId: null,
          nextAttemptAt: now,
        })
        .where(eq(statusEchoes.id, id));
    });
    return null;
  }

  let posted: { channel: string; ts: string };
  try {
    posted = await transport.post({
      channel: claim.channel,
      text: claim.text,
      username: claim.username,
      iconUrl: claim.iconUrl,
      metadata: {
        event_type: ECHO_METADATA_EVENT_TYPE,
        event_payload: { echoId: id, nonce: claim.postNonce },
      },
    });
  } catch (error) {
    // Saving the Declaration already succeeded; retry definite failures and reconcile unknown ones.
    const code = errorCode(error);
    if (isDefinitePostFailure(error)) {
      console.warn('echo_post', { echoId: id, outcome: 'retry', reason: code });
      await db.transaction(async (tx) => {
        const echo = await lockEcho(tx, id);
        if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return;
        await tx
          .update(statusEchoes)
          .set({
            state: 'scheduled',
            claimedAt: null,
            postNonce: null,
            claimedText: null,
            channelId: null,
            lastError: code,
            nextAttemptAt: new Date(now.getTime() + retryDelay(error)),
          })
          .where(eq(statusEchoes.id, id));
      });
      return 'retrying';
    }
    // Unknown outcome (timeout, network error, 5xx, malformed response): stay in `posting` so the
    // next run checks channel history for the nonce instead of posting a duplicate.
    console.warn('echo_post', { echoId: id, outcome: 'reconcile_pending', reason: code });
    await db.transaction(async (tx) => {
      const echo = await lockEcho(tx, id);
      if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return;
      await tx
        .update(statusEchoes)
        .set({
          lastError: code,
          nextAttemptAt: new Date(now.getTime() + Math.max(staleClaimMs, retryDelay(error))),
        })
        .where(eq(statusEchoes.id, id));
    });
    return 'retrying';
  }

  // Phase 3: record the posted result in a second short transaction. If this commit fails, the
  // row stays in `posting` with its nonce and is adopted by reconciliation on the next run.
  try {
    await db.transaction(async (tx) => {
      const echo = await lockEcho(tx, id);
      if (!echo || echo.state !== 'posting' || echo.postNonce !== claim.postNonce) return;
      await tx
        .update(statusEchoes)
        .set({
          state: 'posted',
          channelId: posted.channel,
          ts: posted.ts,
          postedText: claim.text,
          postedAt: now,
          lastError: null,
        })
        .where(eq(statusEchoes.id, id));
    });
    return 'posted';
  } catch {
    console.warn('echo_post', { echoId: id, outcome: 'commit_failed_reconcile_pending' });
    return 'retrying';
  }
}

async function syncPostedEcho(
  id: number,
  { now, transport }: { now: Date; transport: EchoTransport }
) {
  const pending = await db.transaction(async (tx) => {
    const echo = await lockEcho(tx, id);
    if (!echo || echo.state !== 'posted' || !echo.channelId || !echo.ts || echo.deletedInSlackAt)
      return null;
    const statuses = await statusesOf(tx, echo.userId);
    const text = renderEcho(echo, replacedEchoDays(echo, echo.statusId, statuses));
    if (text === echo.postedText) return null;
    return { channelId: echo.channelId, ts: echo.ts, text };
  });
  if (!pending || !slackEchoWritesEnabled()) return false;

  try {
    await transport.update({ channel: pending.channelId, ts: pending.ts, text: pending.text });
  } catch (error) {
    if (error instanceof SlackApiError && error.errorCode === 'message_not_found') {
      await db.transaction(async (tx) => {
        const echo = await lockEcho(tx, id);
        if (!echo || echo.state !== 'posted' || echo.deletedInSlackAt) return;
        await tx
          .update(statusEchoes)
          .set({ deletedInSlackAt: now })
          .where(eq(statusEchoes.id, id));
      });
      return false;
    }
    // The next run compares the text again and retries the edit.
    console.warn('echo_update', { echoId: id, outcome: 'retry', reason: errorCode(error) });
    return false;
  }

  await db.transaction(async (tx) => {
    const echo = await lockEcho(tx, id);
    if (!echo || echo.state !== 'posted' || echo.deletedInSlackAt) return;
    await tx.update(statusEchoes).set({ postedText: pending.text }).where(eq(statusEchoes.id, id));
  });
  return true;
}

function echoUsername(
  person: { firstName: string | null; lastName: string | null; email: string } | undefined
) {
  if (!person) return 'Wørk';
  return (
    [person.firstName, person.lastName].filter(Boolean).join(' ') || person.email.split('@')[0]
  );
}

function echoIconUrl(url: string | null | undefined) {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Remember that someone deleted an Echo in Slack, so it is never edited again. Returns whether the
 * message was an Echo; its Declaration is left exactly as it was.
 */
export async function markEchoDeletedInSlack(channelId: string, ts: string, now = new Date()) {
  const rows = await db
    .update(statusEchoes)
    .set({ deletedInSlackAt: now })
    .where(and(eq(statusEchoes.channelId, channelId), eq(statusEchoes.ts, ts)))
    .returning({ id: statusEchoes.id });
  return rows.length > 0;
}

/** Declarations whose Echo could not be posted on its day, shown only to the person. */
export async function notPostedEchoStatusIds(
  statuses: readonly Status[],
  now = new Date()
): Promise<Set<number>> {
  const ids = statuses.map((row) => row.id);
  if (!ids.length) return new Set();
  const echoes = await db.select().from(statusEchoes).where(inArray(statusEchoes.statusId, ids));
  return new Set(
    echoes.flatMap((echo) =>
      echo.statusId !== null &&
      (echo.state === 'failed' ||
        ((echo.state === 'scheduled' || echo.state === 'posting') &&
          isEchoExpired(echo.postOn, now) &&
          !isEchoCancelled(echo, replacedEchoDays(echo, echo.statusId, statuses))))
        ? [echo.statusId]
        : []
    )
  );
}

export type SandboxEcho = {
  id: number;
  name: string;
  profilePicture: string | null;
  text: string;
  postedAt: string;
};

/** Sandbox Echoes as the channel would show them, newest first, plus those still waiting. */
export async function listSandboxEchoes() {
  const rows = await db
    .select({
      echo: statusEchoes,
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
      profilePicture: users.profilePicture,
    })
    .from(statusEchoes)
    .innerJoin(users, eq(users.userId, statusEchoes.userId))
    .where(eq(users.slackTeamId, SANDBOX_TEAM_ID))
    .orderBy(desc(statusEchoes.postedAt), desc(statusEchoes.id))
    .limit(100);
  const posted: SandboxEcho[] = rows.flatMap(({ echo, ...person }) =>
    echo.state === 'posted' && echo.postedText && echo.postedAt
      ? [
          {
            id: echo.id,
            name: echoUsername(person),
            profilePicture: echoIconUrl(person.profilePicture),
            text: echo.postedText,
            postedAt: echo.postedAt.toISOString(),
          },
        ]
      : []
  );
  const waiting = rows
    .filter(
      ({ echo }) =>
        (echo.state === 'scheduled' || echo.state === 'posting') && echo.statusId !== null
    )
    .map(({ echo, ...person }) => ({
      id: echo.id,
      name: echoUsername(person),
      postOn: echo.postOn,
    }))
    .sort((a, b) => a.postOn.localeCompare(b.postOn));
  return { posted, waiting };
}
