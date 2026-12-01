import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db, pool } from '@/db';
import {
  learnedShorthands,
  shorthandObservations,
  slackAiUsage,
  slackMessageFeedback,
  slackMessageProcessing,
  slackMessages,
  status,
  statusCorrections,
  users,
} from '@/db/schema';
import {
  cleanupExpiredSlackMessages,
  enqueueSlackEvent,
  processSlackInbox,
  processQueuedSlackMessage,
  SlackMessagePendingError,
} from '@/lib/slack/inbox';
import { copenhagenDate, extractAttendance, nextDate } from '@/lib/slack/extraction';
import { statusService } from '@/lib/services/statusService';
import { selectActiveStatus } from '@/lib/status/active';
import { syncSlackUsers } from '@/scripts/seed';
import { userService } from '@/lib/services/userService';
import { resolveSlackIdentity } from '@/lib/slack/identity';

const broadcastSend = vi.hoisted(() => vi.fn().mockResolvedValue({ status: 'ok' }));
const broadcastChannel = vi.hoisted(() => vi.fn(() => ({ send: broadcastSend })));

vi.mock('@/lib/supabaseClient', () => ({
  supabase: { channel: broadcastChannel },
}));
vi.mock('@/lib/slack/extraction', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/slack/extraction')>()),
  extractAttendance: vi.fn(),
}));
const team = 'TTEST',
  channel = 'CTEST',
  slackUser = 'UTEST',
  userID = randomUUID();
const messageTs = '1788766200.000001';
const key = `${team}:${channel}:${messageTs}`;
const original = {
  type: 'event_callback',
  team_id: team,
  event_id: 'Ev1',
  event: {
    type: 'message',
    channel,
    user: slackUser,
    ts: messageTs,
    text: 'WFH today',
  },
};
const extraction = {
  decision: 'apply' as const,
  reason: 'clear' as const,
  intervals: [
    {
      status: 'FROM_HOME' as const,
      fromDate: '2026-09-07',
      toDate: '2026-09-07',
      startTime: null,
      endTime: null,
      startApproximate: false,
      endApproximate: false,
      comment: null,
    },
  ],
};

// Poll a due job deterministically: PostgreSQL now() includes microseconds, whereas
// the worker's JS clock has millisecond precision. A real scheduled poll occurs later.
async function makeQueuedMessageDue(messageKey = key) {
  await db
    .update(slackMessages)
    .set({ nextAttemptAt: new Date(0) })
    .where(eq(slackMessages.messageKey, messageKey));
}

// Opt-in only. Never run these mutations against the developer's normal database.
describe.runIf(process.env.SLACK_TEST_DATABASE === '1')(
  'Slack inbox on isolated PostgreSQL',
  () => {
    beforeAll(async () => {
      if (process.env.PGHOST !== '127.0.0.1' || process.env.PGDATABASE !== 'work_slack_test')
        throw new Error('Dedicated local test database required');
      vi.stubEnv('SLACK_TEAM_ID', team);
      vi.stubEnv('SLACK_CHANNEL_ID', channel);
      await db.insert(users).values({
        userId: userID,
        email: `${userID}@example.com`,
        slackTeamId: team,
        slackUserId: slackUser,
      });
    });
    beforeEach(async () => {
      await db.delete(slackMessageProcessing).where(eq(slackMessageProcessing.teamId, team));
      await db.delete(status).where(eq(status.userID, userID));
      await db.delete(slackMessages).where(eq(slackMessages.messageKey, key));
      await db.delete(slackAiUsage).where(eq(slackAiUsage.messageKey, key));
      vi.mocked(extractAttendance).mockReset().mockResolvedValue(extraction);
      broadcastSend.mockClear();
      broadcastChannel.mockClear();
    });
    afterAll(async () => {
      await db.delete(slackMessageProcessing).where(eq(slackMessageProcessing.teamId, team));
      await db.delete(slackAiUsage).where(eq(slackAiUsage.messageKey, key));
      await db.delete(slackMessages).where(eq(slackMessages.messageKey, key));
      await db.delete(users).where(eq(users.userId, userID));
      vi.unstubAllEnvs();
      await pool.end();
    });
    it('shares Ulla’s announcement only with active, same-team mentioned coworkers and tracks edits/deletion', async () => {
      const colleagueIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const slackIds = ['U08KPFPT928', 'U585BUWS2', 'UINACTIVE', 'UOTHERTEAM'];
      try {
        await db.insert(users).values(
          colleagueIds.map((userId, index) => ({
            userId,
            email: `${userId}@example.com`,
            slackUserId: slackIds[index],
            slackTeamId: index === 3 ? 'TOTHER' : team,
            slackDeactivated: index === 2,
          }))
        );
        const message = `Going to Dagrofa logistik in Vejle for the day together with <@U08KPFPT928>, <@U585BUWS2> and Martin Rose <@UINACTIVE> <@UOTHERTEAM> <@UUNKNOWN> <@${slackUser}>`;
        vi.mocked(extractAttendance).mockResolvedValue({
          ...extraction,
          intervals: [
            {
              ...extraction.intervals[0],
              status: 'AT_CLIENT',
              comment: message,
              mentionedUserIds: [...slackIds, 'UUNKNOWN', slackUser, slackIds[0], 'UINVENTED'],
            },
          ],
        });
        await enqueueSlackEvent({ ...original, event: { ...original.event, text: message } });
        await makeQueuedMessageDue();
        expect(await processSlackInbox()).toMatchObject({ applied: 1 });
        let rows = await db.select().from(status).where(eq(status.sourceMessageKey, key));
        expect(rows.map((row) => row.userID).sort()).toEqual(
          [userID, ...colleagueIds.slice(0, 2)].sort()
        );
        expect(rows.every((row) => row.status === 'AT_CLIENT' && row.details === message)).toBe(
          true
        );
        expect(
          await db
            .select()
            .from(shorthandObservations)
            .where(eq(shorthandObservations.messageKey, key))
        ).toEqual([]);
        const [source] = await db
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, key));
        expect(source.slackUserId).toBe(slackUser);
        // A later personal declaration wins over an imported shared announcement.
        await db.insert(status).values({
          userID: colleagueIds[0],
          status: 'FROM_HOME',
          fromDate: '2026-09-07',
          toDate: '2026-09-07',
          announcedAt: new Date('2026-09-07T09:00:00Z'),
        });
        const colleagueStatuses = await statusService.getStatusByUserUserId(colleagueIds[0]);
        expect(
          selectActiveStatus(colleagueStatuses, new Date('2026-09-07T10:00:00Z'))?.status
        ).toBe('FROM_HOME');

        vi.mocked(extractAttendance).mockResolvedValue({
          ...extraction,
          intervals: [
            {
              ...extraction.intervals[0],
              mentionedUserIds: [slackIds[1]],
            },
          ],
        });
        await enqueueSlackEvent({
          ...original,
          event: {
            type: 'message',
            subtype: 'message_changed',
            channel,
            event_ts: '1788766500.000001',
            message: {
              ...original.event,
              text: `WFH together with <@${slackIds[1]}>`,
              edited: { ts: '1788766500.000001' },
            },
          },
        });
        await makeQueuedMessageDue();
        await processSlackInbox();
        expect(broadcastSend).toHaveBeenLastCalledWith(
          expect.objectContaining({
            payload: {
              affectedUserIds: expect.arrayContaining([userID, ...colleagueIds.slice(0, 2)]),
            },
          })
        );
        rows = await db.select().from(status).where(eq(status.sourceMessageKey, key));
        expect(rows.map((row) => row.userID).sort()).toEqual([userID, colleagueIds[1]].sort());
        expect(rows.every((row) => row.status === 'FROM_HOME')).toBe(true);

        await enqueueSlackEvent({
          ...original,
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel,
            deleted_ts: messageTs,
            event_ts: '1788766600.000001',
          },
        });
        await processQueuedSlackMessage(key, '1788766600.000001');
        expect(broadcastSend).toHaveBeenLastCalledWith(
          expect.objectContaining({
            payload: { affectedUserIds: expect.arrayContaining([userID, colleagueIds[1]]) },
          })
        );
        expect(await db.select().from(status).where(eq(status.sourceMessageKey, key))).toEqual([]);
      } finally {
        await db.delete(users).where(inArray(users.userId, colleagueIds));
      }
    });

    it.each([
      [
        'WFH, <@U123> is at a client',
        { ...extraction, intervals: [{ ...extraction.intervals[0], mentionedUserIds: [] }] },
      ],
      [
        'At a client for a meeting with <@U123>',
        {
          ...extraction,
          intervals: [
            { ...extraction.intervals[0], status: 'AT_CLIENT' as const, mentionedUserIds: [] },
          ],
        },
      ],
      [
        'Is <@U123> also WFH?',
        { decision: 'review' as const, reason: 'other_person' as const, intervals: [] },
      ],
      [
        '<@U123> is WFH',
        { decision: 'review' as const, reason: 'other_person' as const, intervals: [] },
      ],
    ])('does not copy unrelated or coworker-only attendance: %s', async (message, output) => {
      const colleagueId = randomUUID();
      try {
        await db.insert(users).values({
          userId: colleagueId,
          email: `${colleagueId}@example.com`,
          slackTeamId: team,
          slackUserId: 'U123',
        });
        vi.mocked(extractAttendance).mockResolvedValue(output);
        await enqueueSlackEvent({ ...original, event: { ...original.event, text: message } });
        await makeQueuedMessageDue();
        await processSlackInbox();
        expect(await db.select().from(status).where(eq(status.userID, colleagueId))).toEqual([]);
        expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(
          output.decision === 'apply' ? 1 : 0
        );
      } finally {
        await db.delete(users).where(eq(users.userId, colleagueId));
      }
    });

    it('keeps a relevant Slack emoji when extraction has no comment and replaces it on edit', async () => {
      await enqueueSlackEvent({
        ...original,
        event: { ...original.event, text: 'WFH 🏡 today' },
      });
      await makeQueuedMessageDue();
      await processSlackInbox();
      let rows = await db.select().from(status).where(eq(status.userID, userID));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ emoji: '🏡', details: null });
      await enqueueSlackEvent({
        ...original,
        event_id: 'EvEmojiEdit',
        event: {
          type: 'message',
          subtype: 'message_changed',
          channel,
          event_ts: '1788766500.000001',
          message: {
            ...original.event,
            text: 'WFH today :tada:',
            edited: { ts: '1788766500.000001' },
          },
        },
      });
      await makeQueuedMessageDue();
      await processSlackInbox();
      rows = await db.select().from(status).where(eq(status.userID, userID));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ emoji: '🏠', details: null });
    });

    it('deduplicates deliveries and clears text after writing one status', async () => {
      await Promise.all([enqueueSlackEvent(original), enqueueSlackEvent(original)]);
      await makeQueuedMessageDue();
      expect(await processSlackInbox()).toMatchObject({ applied: 1 });
      expect(await processSlackInbox()).toMatchObject({ applied: 0 });
      const rows = await db.select().from(status).where(eq(status.userID, userID));
      expect(rows).toHaveLength(1);
      expect(rows[0].details).toBeNull();
      const [job] = await db.select().from(slackMessages).where(eq(slackMessages.messageKey, key));
      expect(job.text).toBeNull();
      expect(job.state).toBe('applied');
      expect(job.reviewText).toBeNull();
      expect(job.convertedToStatus).toBe(true);
      expect(job.processedAt).toBeInstanceOf(Date);
      expect(
        await db
          .select()
          .from(slackMessageProcessing)
          .where(eq(slackMessageProcessing.messageKey, key))
      ).toMatchObject([
        {
          messageKey: key,
          teamId: team,
          channelId: channel,
          usedAi: false,
          handledAt: expect.any(Date),
        },
      ]);
    });
    it('retains a recorded AI charge after the Slack message is deleted', async () => {
      vi.mocked(extractAttendance).mockImplementationOnce(async (_text, _date, usage) => {
        await usage?.onStart('provider/model');
        await usage?.onFinish({
          state: 'completed',
          costUsd: '0.000012345678',
          inputTokens: 20,
          outputTokens: 7,
          responseId: 'response-1',
        });
        return extraction;
      });
      await enqueueSlackEvent(original);
      await makeQueuedMessageDue();
      expect(await processSlackInbox(1, key)).toMatchObject({ applied: 1 });
      const [recorded] = await db
        .select()
        .from(slackAiUsage)
        .where(eq(slackAiUsage.messageKey, key));
      expect(recorded).toMatchObject({
        messageKey: key,
        revision: messageTs,
        teamId: team,
        channelId: channel,
        model: 'provider/model',
        state: 'completed',
        costUsd: '0.000012345678',
        inputTokens: 20,
        outputTokens: 7,
        responseId: 'response-1',
      });
      expect(recorded.completedAt).toBeInstanceOf(Date);
      expect(recorded).not.toHaveProperty('text');
      const [handled] = await db
        .select()
        .from(slackMessageProcessing)
        .where(eq(slackMessageProcessing.messageKey, key));
      expect(handled).toMatchObject({ usedAi: true, handledAt: expect.any(Date) });
      await db.insert(slackMessageFeedback).values({
        messageKey: key,
        revision: messageTs,
        preferredStatus: 'FROM_HOME',
        note: 'expected work from home',
        reviewerUserId: userID,
      });
      await enqueueSlackEvent({
        ...original,
        event: {
          type: 'message',
          subtype: 'message_deleted',
          channel,
          deleted_ts: messageTs,
          event_ts: '1788766201.000001',
          previous_message: original.event,
        },
      });
      expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(0);
      expect(
        await db.select().from(slackMessageFeedback).where(eq(slackMessageFeedback.messageKey, key))
      ).toHaveLength(0);
      expect(
        await db.select().from(slackAiUsage).where(eq(slackAiUsage.messageKey, key))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(slackMessageProcessing)
          .where(eq(slackMessageProcessing.messageKey, key))
      ).toEqual([handled]);
    });
    it('retains the first handling time and sticky AI classification across edits', async () => {
      await enqueueSlackEvent(original);
      await makeQueuedMessageDue();
      await processSlackInbox(1, key);
      const [first] = await db
        .select()
        .from(slackMessageProcessing)
        .where(eq(slackMessageProcessing.messageKey, key));
      expect(first.usedAi).toBe(false);
      vi.mocked(extractAttendance).mockImplementationOnce(async (_text, _date, observer) => {
        await observer?.onStart('provider/model');
        return extraction;
      });
      for (const revision of ['1788766700.000001', '1788766800.000001']) {
        await enqueueSlackEvent({
          ...original,
          event: {
            type: 'message',
            subtype: 'message_changed',
            channel,
            event_ts: revision,
            message: {
              ...original.event,
              text: 'Edited attendance message',
              edited: { ts: revision },
            },
          },
        });
        await makeQueuedMessageDue();
        await processSlackInbox(1, key);
      }
      const handled = await db
        .select()
        .from(slackMessageProcessing)
        .where(eq(slackMessageProcessing.messageKey, key));
      expect(handled).toHaveLength(1);
      expect(handled[0]).toMatchObject({ usedAi: true, handledAt: first.handledAt });
    });
    it('counts a retried message once and includes a failed AI attempt in its classification', async () => {
      await enqueueSlackEvent(original);
      vi.mocked(extractAttendance).mockImplementationOnce(async (_text, _date, observer) => {
        await observer?.onStart('provider/model');
        throw new Error('temporary AI failure');
      });
      await makeQueuedMessageDue();
      await processSlackInbox(1, key);
      expect(
        await db
          .select()
          .from(slackMessageProcessing)
          .where(eq(slackMessageProcessing.messageKey, key))
      ).toHaveLength(0);
      await makeQueuedMessageDue();
      await processSlackInbox(1, key);
      expect(
        await db
          .select()
          .from(slackMessageProcessing)
          .where(eq(slackMessageProcessing.messageKey, key))
      ).toMatchObject([{ usedAi: true }]);
    });
    it('does not count oversized intake or exhausted processing as handling', async () => {
      await enqueueSlackEvent({
        ...original,
        event: { ...original.event, text: 'x'.repeat(12001) },
      });
      expect(
        await db
          .select()
          .from(slackMessageProcessing)
          .where(eq(slackMessageProcessing.messageKey, key))
      ).toHaveLength(0);
      await db.delete(slackMessages).where(eq(slackMessages.messageKey, key));
      await enqueueSlackEvent(original);
      await db.update(slackMessages).set({ attempts: 5 }).where(eq(slackMessages.messageKey, key));
      await makeQueuedMessageDue();
      await processSlackInbox(1, key);
      expect(
        await db
          .select()
          .from(slackMessageProcessing)
          .where(eq(slackMessageProcessing.messageKey, key))
      ).toHaveLength(0);
    });
    it('applies uncertain status as a source-linked description using the original message text and Copenhagen day', async () => {
      const uncertainMessageTs = '1788733800.000001';
      const uncertainKey = `${team}:${channel}:${uncertainMessageTs}`;
      const uncertainMessage = {
        ...original,
        event: {
          ...original.event,
          ts: uncertainMessageTs,
          text: 'Maybe I can work from home',
        },
      };
      vi.mocked(extractAttendance).mockResolvedValue({
        decision: 'review',
        reason: 'uncertain_status',
        intervals: [],
      });
      try {
        await enqueueSlackEvent(uncertainMessage);
        await makeQueuedMessageDue(uncertainKey);
        expect(await processSlackInbox(1, uncertainKey)).toMatchObject({ applied: 1 });
        const [row] = await db.select().from(status).where(eq(status.userID, userID));
        expect(row).toMatchObject({
          userID,
          status: null,
          details: uncertainMessage.event.text,
          fromDate: '2026-09-07',
          toDate: '2026-09-07',
          sourceMessageKey: uncertainKey,
        });
        const [job] = await db
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, uncertainKey));
        expect(job).toMatchObject({
          state: 'applied',
          text: null,
          reviewText: uncertainMessage.event.text,
          convertedToStatus: false,
        });
        expect(job.processedAt).toBeInstanceOf(Date);
        expect(job.outcome).toEqual({ reason: 'uncertain_status', affectedUserIds: [userID] });
        expect(broadcastChannel).toHaveBeenCalledWith('status-sync');
        expect(broadcastSend).toHaveBeenCalledWith({
          type: 'broadcast',
          event: 'status_updated',
          payload: { affectedUserIds: [userID] },
        });
      } finally {
        await db.delete(slackMessages).where(eq(slackMessages.messageKey, uncertainKey));
      }
    });
    it('updates and removes an uncertain status description with Slack edits and deletion', async () => {
      const uncertainMessageTs = '1788733800.000001';
      const uncertainKey = `${team}:${channel}:${uncertainMessageTs}`;
      const editedRevision = '1788737400.000001';
      const uncertainMessage = {
        ...original,
        event: {
          ...original.event,
          ts: uncertainMessageTs,
          text: 'Maybe I can work from home',
        },
      };
      vi.mocked(extractAttendance).mockResolvedValue({
        decision: 'review',
        reason: 'uncertain_status',
        intervals: [],
      });
      try {
        await enqueueSlackEvent(uncertainMessage);
        await makeQueuedMessageDue(uncertainKey);
        await processSlackInbox(1, uncertainKey);
        await enqueueSlackEvent({
          ...uncertainMessage,
          event: {
            ...uncertainMessage.event,
            subtype: 'message_changed',
            event_ts: editedRevision,
            message: {
              ...uncertainMessage.event,
              text: 'Possibly working from home',
              edited: { ts: editedRevision },
            },
          },
        });
        await makeQueuedMessageDue(uncertainKey);
        await processSlackInbox(1, uncertainKey);
        const [editedJob] = await db
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, uncertainKey));
        expect(editedJob).toMatchObject({
          revision: editedRevision,
          reviewText: 'Possibly working from home',
          convertedToStatus: false,
        });
        expect(await db.select().from(status).where(eq(status.userID, userID))).toMatchObject([
          { details: 'Possibly working from home', sourceMessageKey: uncertainKey },
        ]);
        await enqueueSlackEvent({
          ...uncertainMessage,
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel,
            deleted_ts: uncertainMessageTs,
            event_ts: '1788737500.000001',
            previous_message: uncertainMessage.event,
          },
        });
        await expect(
          processQueuedSlackMessage(uncertainKey, '1788737500.000001')
        ).resolves.toBeUndefined();
        expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(0);
        const [deletedJob] = await db
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, uncertainKey));
        expect(deletedJob).toMatchObject({
          state: 'deleted',
          reviewText: null,
          convertedToStatus: null,
        });
      } finally {
        await db.delete(slackMessages).where(eq(slackMessages.messageKey, uncertainKey));
      }
    });
    it.each([
      'uncertain_date',
      'uncertain_time',
      'other_person',
      'conflicting',
      'unsupported',
    ] as const)('keeps %s extraction decisions in review', async (reason) => {
      vi.mocked(extractAttendance).mockResolvedValue({
        decision: 'review',
        reason,
        intervals: [],
      });
      await enqueueSlackEvent(original);
      expect(await processSlackInbox(1, key)).toMatchObject({ review: 1, applied: 0 });
      expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(0);
      const [job] = await db.select().from(slackMessages).where(eq(slackMessages.messageKey, key));
      expect(job).toMatchObject({
        state: 'review',
        text: null,
        reviewText: original.event.text,
        convertedToStatus: false,
        outcome: { reason },
      });
      expect(job.processedAt).toBeInstanceOf(Date);
      expect(broadcastSend).not.toHaveBeenCalled();
    });
    it('processes a newly received message immediately, ahead of earlier-day backlog', async () => {
      const newer = { ...original, event: { ...original.event, ts: '1788852700.000001' } };
      const newerKey = `${team}:${channel}:${newer.event.ts}`;
      try {
        expect(await enqueueSlackEvent(original)).toMatchObject({
          outcome: 'queued',
          messageKey: key,
        });
        expect(await enqueueSlackEvent(original)).toMatchObject({ outcome: 'duplicate_or_stale' });
        expect(await enqueueSlackEvent(newer)).toMatchObject({
          outcome: 'queued',
          messageKey: newerKey,
        });
        // No clock adjustment: the new insert must already be due for event-triggered work.
        expect(await processSlackInbox(1, newerKey)).toMatchObject({ applied: 1 });
        const [older] = await db
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, key));
        expect(older.state).toBe('pending');
        expect(older.attempts).toBe(0);
        expect(await processSlackInbox(1, newerKey)).toMatchObject({ applied: 0 });
        expect(await processSlackInbox()).toMatchObject({ applied: 1 });
      } finally {
        await db.delete(slackMessages).where(eq(slackMessages.messageKey, newerKey));
      }
    });
    it('claims an event-triggered message only once under concurrent workers', async () => {
      await enqueueSlackEvent(original);
      const results = await Promise.all([processSlackInbox(1, key), processSlackInbox(1, key)]);
      expect(results.reduce((sum, result) => sum + result.applied, 0)).toBe(1);
      expect(extractAttendance).toHaveBeenCalledOnce();
      expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(1);
    });
    it('keeps a failed queue job pending through backoff and acknowledges only after success', async () => {
      await enqueueSlackEvent(original);
      vi.mocked(extractAttendance).mockRejectedValueOnce(new Error('temporary outage'));
      await expect(processQueuedSlackMessage(key, messageTs)).rejects.toBeInstanceOf(
        SlackMessagePendingError
      );
      await expect(processQueuedSlackMessage(key, messageTs)).rejects.toMatchObject({
        afterSeconds: expect.any(Number),
      });
      expect(extractAttendance).toHaveBeenCalledTimes(1);
      const [pending] = await db
        .select()
        .from(slackMessages)
        .where(eq(slackMessages.messageKey, key));
      expect(pending).toMatchObject({ state: 'pending', attempts: 1, text: original.event.text });
      await makeQueuedMessageDue();
      await expect(processQueuedSlackMessage(key, messageTs)).resolves.toBeUndefined();
      await expect(processQueuedSlackMessage(key, messageTs)).resolves.toBeUndefined();
      expect(extractAttendance).toHaveBeenCalledTimes(2);
      expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(1);
    });
    it('does not acknowledge a delivery while another worker holds the database lease', async () => {
      await enqueueSlackEvent(original);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(extractAttendance).mockImplementationOnce(async () => {
        await held;
        return extraction;
      });
      const first = processQueuedSlackMessage(key, messageTs);
      try {
        await vi.waitFor(() => expect(extractAttendance).toHaveBeenCalledOnce());
        await expect(processQueuedSlackMessage(key, messageTs)).rejects.toBeInstanceOf(
          SlackMessagePendingError
        );
      } finally {
        release();
      }
      await expect(first).resolves.toBeUndefined();
    });
    it('acknowledges old revisions without processing a newer edit', async () => {
      await enqueueSlackEvent(original);
      const revision = '1788766700.000001';
      await enqueueSlackEvent({
        ...original,
        event: {
          type: 'message',
          channel,
          subtype: 'message_changed',
          message: { ...original.event, text: 'WFH tomorrow', edited: { ts: revision } },
        },
      });
      await expect(processQueuedSlackMessage(key, messageTs)).resolves.toBeUndefined();
      expect(extractAttendance).not.toHaveBeenCalled();
      await expect(processQueuedSlackMessage(key, revision)).resolves.toBeUndefined();
      expect(extractAttendance).toHaveBeenCalledOnce();
    });
    it('bounds repeated killed workers without another AI call and clears the source text', async () => {
      await enqueueSlackEvent(original);
      await db
        .update(slackMessages)
        .set({ attempts: 5, nextAttemptAt: new Date(0) })
        .where(eq(slackMessages.messageKey, key));
      await expect(processQueuedSlackMessage(key, messageTs)).resolves.toBeUndefined();
      expect(extractAttendance).not.toHaveBeenCalled();
      const [job] = await db.select().from(slackMessages).where(eq(slackMessages.messageKey, key));
      expect(job).toMatchObject({
        state: 'review',
        text: null,
        outcome: { reason: 'processing_failed' },
        reviewText: original.event.text,
        convertedToStatus: false,
      });
      expect(job.processedAt).toBeInstanceOf(Date);
    });
    it('stops queue retries after five failed extraction attempts', async () => {
      await enqueueSlackEvent(original);
      vi.mocked(extractAttendance).mockRejectedValue(new Error('provider down'));
      for (let attempt = 1; attempt <= 5; attempt++) {
        await makeQueuedMessageDue();
        if (attempt < 5)
          await expect(processQueuedSlackMessage(key, messageTs)).rejects.toBeInstanceOf(
            SlackMessagePendingError
          );
        else await expect(processQueuedSlackMessage(key, messageTs)).resolves.toBeUndefined();
      }
      expect(extractAttendance).toHaveBeenCalledTimes(5);
      const [job] = await db.select().from(slackMessages).where(eq(slackMessages.messageKey, key));
      expect(job).toMatchObject({
        state: 'review',
        text: null,
        attempts: 5,
        reviewText: original.event.text,
        convertedToStatus: false,
        outcome: {
          reason: 'processing_failed',
          failureReason: expect.stringMatching(/^(extraction_failed|gateway_key_missing)$/),
        },
      });
      expect(job.processedAt).toBeInstanceOf(Date);
    });
    it('can purge expired text during daily maintenance without processing any job', async () => {
      await enqueueSlackEvent(original);
      await db
        .update(slackMessages)
        .set({ receivedAt: new Date(Date.now() - 86400001) })
        .where(eq(slackMessages.messageKey, key));
      await cleanupExpiredSlackMessages();
      expect(extractAttendance).not.toHaveBeenCalled();
      const [job] = await db.select().from(slackMessages).where(eq(slackMessages.messageKey, key));
      expect(job).toMatchObject({
        state: 'review',
        text: null,
        outcome: { reason: 'processing_expired' },
        reviewText: original.event.text,
        convertedToStatus: false,
      });
      expect(job.processedAt).toBeInstanceOf(Date);
      await expect(processQueuedSlackMessage(key, messageTs)).resolves.toBeUndefined();
    });
    it('persists and updates AI-separated comments while applying uncertain descriptions and deletion behavior', async () => {
      const real =
        await vi.importActual<typeof import('@/lib/slack/extraction')>('@/lib/slack/extraction');
      vi.mocked(extractAttendance).mockImplementation(real.extractAttendance);
      vi.stubEnv('AI_GATEWAY_API_KEY', 'synthetic-test-key');
      vi.stubEnv('SLACK_EXTRACTION_MODEL', 'mock-model');
      const response = (comment: string | null, decision = 'apply') =>
        new Response(
          JSON.stringify({
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    decision,
                    reason: decision === 'apply' ? 'clear' : 'uncertain_status',
                    intervals:
                      decision === 'apply'
                        ? [
                            {
                              ...extraction.intervals[0],
                              status: 'IN_LATE',
                              comment,
                              mentionedUserIds: [],
                            },
                          ]
                        : [],
                  }),
                },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } }
        );
      const request = vi
        .fn()
        .mockResolvedValueOnce(response('going to dentist'))
        .mockResolvedValueOnce(response('waiting for a repair technician'))
        .mockResolvedValueOnce(response('invented diagnosis'))
        .mockResolvedValueOnce(response(null, 'review'))
        .mockResolvedValueOnce(response(null));
      vi.stubGlobal('fetch', request);
      const edited = (text: string, revision: string) => ({
        ...original,
        event: {
          type: 'message',
          subtype: 'message_changed',
          channel,
          event_ts: revision,
          message: { ...original.event, text, edited: { ts: revision } },
        },
      });
      const read = () => db.select().from(status).where(eq(status.userID, userID));
      try {
        await enqueueSlackEvent({
          ...original,
          event: { ...original.event, text: 'in later, going to dentist' },
        });
        await makeQueuedMessageDue();
        await processSlackInbox();
        expect(await read()).toMatchObject([
          {
            userID,
            status: 'IN_LATE',
            details: 'in later, going to dentist',
            time: null,
            sourceMessageKey: key,
          },
        ]);
        const [job] = await db
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, key));
        expect(job.text).toBeNull();
        await enqueueSlackEvent(
          edited('in later, waiting for a repair technician', '1788766500.000001')
        );
        // Keep the old status/comment until the replacement is validated and committed.
        expect((await read())[0].details).toBe('in later, going to dentist');
        await processSlackInbox();
        expect(await read()).toMatchObject([
          { details: 'in later, waiting for a repair technician' },
        ]);
        expect(await read()).toHaveLength(1);
        await enqueueSlackEvent(edited('in later, going to dentist', '1788766600.000001'));
        await processSlackInbox();
        expect((await read())[0].details).toBe('in later, waiting for a repair technician');
        await enqueueSlackEvent(edited('maybe later', '1788766700.000001'));
        await processSlackInbox();
        expect((await read())[0].details).toBe('maybe later');
        await enqueueSlackEvent(edited('in later', '1788766800.000001'));
        await processSlackInbox();
        expect((await read())[0].details).toBe('Arrival time unspecified');
        await db.insert(status).values({ userID, status: 'VACATION', details: 'manual comment' });
        await enqueueSlackEvent({
          ...original,
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel,
            deleted_ts: messageTs,
            ts: '1788766900.000001',
          },
        });
        expect(await read()).toMatchObject([{ details: 'manual comment' }]);
        expect(await read()).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it.each(['review', 'ignore'] as const)(
      '%s edits handle descriptions, preserve manual rows and ignore stale replay',
      async (decision) => {
        await db.insert(status).values({ userID, status: 'VACATION', details: 'manual' });
        await enqueueSlackEvent(original);
        await makeQueuedMessageDue();
        await processSlackInbox();
        const edited = {
          ...original,
          event: {
            type: 'message',
            subtype: 'message_changed',
            channel,
            event_ts: '1788766500.000001',
            message: {
              ...original.event,
              text: 'Maybe tomorrow',
              edited: { ts: '1788766500.000001' },
            },
          },
        };
        vi.mocked(extractAttendance).mockResolvedValue({
          decision,
          reason: decision === 'review' ? 'uncertain_date' : 'not_attendance',
          intervals: [],
        });
        await enqueueSlackEvent(edited);
        await makeQueuedMessageDue();
        await processSlackInbox();
        await enqueueSlackEvent(original);
        await makeQueuedMessageDue();
        let rows = await db.select().from(status).where(eq(status.userID, userID));
        expect(rows).toHaveLength(2);
        expect(rows.find((row) => row.sourceMessageKey === key)).toMatchObject(
          decision === 'ignore'
            ? { status: null, details: edited.event.message.text }
            : { status: 'FROM_HOME' }
        );
        expect(rows.some((row) => row.details === 'manual')).toBe(true);
        await enqueueSlackEvent({
          ...original,
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel,
            deleted_ts: messageTs,
            event_ts: '1788766600.000001',
            previous_message: original.event,
          },
        });
        await enqueueSlackEvent(edited);
        const [job] = await db
          .select()
          .from(slackMessages)
          .where(eq(slackMessages.messageKey, key));
        expect(job.state).toBe('deleted');
        rows = await db.select().from(status).where(eq(status.userID, userID));
        expect(rows).toHaveLength(1);
      }
    );
    it('does not commit stale AI results when a deletion arrives during processing', async () => {
      await enqueueSlackEvent(original);
      await makeQueuedMessageDue();
      vi.mocked(extractAttendance).mockImplementation(async () => {
        await enqueueSlackEvent({
          ...original,
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel,
            deleted_ts: messageTs,
            event_ts: '1788766600.000001',
            previous_message: original.event,
          },
        });
        return extraction;
      });
      expect(await processSlackInbox()).toMatchObject({ superseded: 1 });
      expect(
        await db
          .select()
          .from(slackMessageProcessing)
          .where(eq(slackMessageProcessing.messageKey, key))
      ).toHaveLength(0);
      expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(0);
    });
    it('backs off failures and clears abandoned text after 24 hours', async () => {
      await enqueueSlackEvent(original);
      await makeQueuedMessageDue();
      vi.mocked(extractAttendance).mockRejectedValue(new Error('AI unavailable'));
      expect(await processSlackInbox()).toMatchObject({ retried: 1 });
      expect(await processSlackInbox()).toMatchObject({ retried: 0 });
      await db
        .update(slackMessages)
        .set({ receivedAt: new Date(Date.now() - 90000000) })
        .where(eq(slackMessages.messageKey, key));
      await processSlackInbox();
      const [job] = await db.select().from(slackMessages).where(eq(slackMessages.messageKey, key));
      expect(job.text).toBeNull();
      expect(job.state).toBe('review');
    });
    it('links a legacy email once under racing logins and preserves its old ID/history', async () => {
      const legacyID = randomUUID(),
        email = `${legacyID}@example.com`;
      await db.insert(users).values({ userId: legacyID, email: email.toUpperCase() });
      await db.insert(status).values({ userID: legacyID, status: 'FROM_HOME' });
      const identity = { email, slackTeamId: team, slackUserId: 'ULEGACY' };
      try {
        const results = await Promise.all([
          resolveSlackIdentity(identity),
          resolveSlackIdentity(identity),
        ]);
        expect(results.every((user) => user.userId === legacyID)).toBe(true);
        await expect(resolveSlackIdentity({ ...identity, slackUserId: 'UOTHER' })).rejects.toThrow(
          'already linked'
        );
        expect(await db.select().from(status).where(eq(status.userID, legacyID))).toHaveLength(1);
      } finally {
        await db.delete(users).where(eq(users.userId, legacyID));
      }
    });

    it('grants the approved identity on first provisioning and preserves a later revocation', async () => {
      const identity = {
        slackTeamId: 'T02HKL21R',
        slackUserId: 'U05NP1NF3QB',
        email: 'message-review-bootstrap@example.com',
      };
      const created = await resolveSlackIdentity(identity);
      try {
        expect(created.systemRole).toBe('ADMIN');
        await db
          .update(users)
          .set({ systemRole: 'EMPLOYEE' })
          .where(eq(users.userId, created.userId));

        const signedInAgain = await resolveSlackIdentity(identity);
        expect(signedInAgain.systemRole).toBe('EMPLOYEE');
      } finally {
        await db.delete(users).where(eq(users.userId, created.userId));
      }
    });

    it('grants the approved identity when linking an existing unlinked account', async () => {
      const legacyUserId = randomUUID();
      const identity = {
        slackTeamId: 'T02HKL21R',
        slackUserId: 'U05NP1NF3QB',
        email: `${legacyUserId}@example.com`,
      };
      await db.insert(users).values({ userId: legacyUserId, email: identity.email });
      try {
        const linked = await resolveSlackIdentity(identity);
        expect(linked.userId).toBe(legacyUserId);
        expect(linked.systemRole).toBe('ADMIN');
      } finally {
        await db.delete(users).where(eq(users.userId, legacyUserId));
      }
    });

    it('orders manual/imported announcements using timestamptz even when created_at wall clocks differ', async () => {
      const rows = await db
        .insert(status)
        .values([
          {
            userID,
            status: 'IN_OFFICE',
            createdAt: '2026-09-07 10:00:00',
            announcedAt: new Date('2026-09-07T08:00:00Z'),
            fromDate: '2026-09-07',
            toDate: '2026-09-07',
          },
          {
            userID,
            status: 'FROM_HOME',
            createdAt: '2026-09-07 09:00:00',
            announcedAt: new Date('2026-09-07T09:00:00Z'),
            fromDate: '2026-09-07',
            toDate: '2026-09-07',
          },
        ])
        .returning();
      expect(selectActiveStatus(rows, new Date('2026-09-07T10:00:00Z'))?.status).toBe('FROM_HOME');
    });
    it('deactivates mapped users from a full snapshot without removing their history', async () => {
      await db.insert(status).values({ userID, status: 'FROM_HOME' });
      vi.stubEnv('SLACK_BOT_TOKEN', 'synthetic-bot');
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ ok: true, team_id: team, user_id: 'BTEST' }), {
            status: 200,
          })
        )
      );
      try {
        await syncSlackUsers([{ id: slackUser, team_id: team, deleted: true }]);
        const [inactive] = await db.select().from(users).where(eq(users.userId, userID));
        expect(inactive.slackDeactivated).toBe(true);
        expect((await userService.getAllUsers()).some((user) => user.userId === userID)).toBe(
          false
        );
        await expect(
          resolveSlackIdentity({ slackTeamId: team, slackUserId: slackUser, email: inactive.email })
        ).rejects.toThrow('inactive');
        expect(await db.select().from(status).where(eq(status.userID, userID))).toHaveLength(1);
      } finally {
        await db.update(users).set({ slackDeactivated: false }).where(eq(users.userId, userID));
        vi.unstubAllGlobals();
      }
    });
    describe('learned shorthands', () => {
      const phrase = 'Hos kunden i dag og i morgen';
      const learnedKeys: string[] = [];
      // The AI reading of the phrase: at the client today and tomorrow, from the message's own day.
      const reading =
        (status: 'AT_CLIENT' | 'AWAY' = 'AT_CLIENT') =>
        async (_text: string, instant: Date) => {
          const day = copenhagenDate(instant);
          return {
            ...extraction,
            intervals: [
              { ...extraction.intervals[0], status, fromDate: day, toDate: nextDate(day) },
            ],
          };
        };
      let sequence = 0;
      /** Slack ts for a Copenhagen morning, recorded for cleanup. */
      const tsOn = (day: string) => {
        const ts = `${Date.parse(`${day}T06:00:00Z`) / 1000}.${String(++sequence).padStart(6, '0')}`;
        learnedKeys.push(`${team}:${channel}:${ts}`);
        return ts;
      };
      const keyOf = (ts: string) => `${team}:${channel}:${ts}`;
      const deliver = async (event: Record<string, unknown>, ts: string) => {
        await enqueueSlackEvent({
          type: 'event_callback',
          team_id: team,
          event_id: `Ev${ts}`,
          event,
        });
        await makeQueuedMessageDue(keyOf(ts));
        return processSlackInbox(1, keyOf(ts));
      };
      const send = (ts: string, text = phrase) =>
        deliver({ type: 'message', channel, user: slackUser, ts, text }, ts);
      const rule = async () => {
        const [row] = await db
          .select()
          .from(learnedShorthands)
          .where(eq(learnedShorthands.teamId, team));
        return row;
      };
      const observation = async (ts: string) => {
        const [row] = await db
          .select()
          .from(shorthandObservations)
          .where(eq(shorthandObservations.messageKey, keyOf(ts)));
        return row;
      };
      const statusesOf = (ts: string) =>
        db
          .select()
          .from(status)
          .where(eq(status.sourceMessageKey, keyOf(ts)));
      const cleanup = async () => {
        await db.delete(learnedShorthands).where(eq(learnedShorthands.teamId, team));
        await db.delete(statusCorrections).where(eq(statusCorrections.userId, userID));
        if (learnedKeys.length) {
          await db.delete(slackMessages).where(inArray(slackMessages.messageKey, learnedKeys));
          await db.delete(slackAiUsage).where(inArray(slackAiUsage.messageKey, learnedKeys));
        }
      };
      beforeEach(async () => {
        vi.stubEnv('SLACK_SHORTHAND_LEARNING_THRESHOLD', '2');
        await cleanup();
        vi.mocked(extractAttendance).mockImplementation(reading());
      });
      afterAll(cleanup);

      it('learns a phrase at the threshold and answers later messages without AI', async () => {
        const first = tsOn('2026-09-07');
        await send(first);
        // Reprocessing the same message through an edit replaces its evidence.
        const revision = tsOn('2026-09-07');
        await deliver(
          {
            type: 'message',
            subtype: 'message_changed',
            channel,
            event_ts: revision,
            message: { user: slackUser, text: phrase, ts: first, edited: { ts: revision } },
            previous_message: { user: slackUser, ts: first },
          },
          first
        );
        expect(extractAttendance).toHaveBeenCalledTimes(2);
        expect(await rule()).toBeUndefined();

        await send(tsOn('2026-09-08'));
        expect(await rule()).toMatchObject({
          state: 'active',
          occurrences: 2,
          phrase: phrase.toLowerCase(),
        });

        const third = tsOn('2026-09-17');
        expect(await send(third, '  HOS KUNDEN i dag og i morgen. ')).toMatchObject({ applied: 1 });
        expect(extractAttendance).toHaveBeenCalledTimes(3);
        // Dates come from the new message, never from the messages the rule was learned from.
        expect(await statusesOf(third)).toMatchObject([
          { status: 'AT_CLIENT', fromDate: '2026-09-17', toDate: '2026-09-18', details: null },
        ]);
        expect(await observation(third)).toMatchObject({
          source: 'learned',
          learnedShorthandId: (await rule()).id,
        });

        // Anything beyond the learned phrase still reaches AI.
        await send(tsOn('2026-09-18'), `${phrase}, men syg i morgen`);
        expect(extractAttendance).toHaveBeenCalledTimes(4);
      });

      it('neither records nor learns without a configured threshold', async () => {
        vi.stubEnv('SLACK_SHORTHAND_LEARNING_THRESHOLD', '');
        for (const day of ['2026-09-07', '2026-09-08', '2026-09-09']) await send(tsOn(day));
        expect(extractAttendance).toHaveBeenCalledTimes(3);
        expect(await rule()).toBeUndefined();
        expect(
          await db
            .select()
            .from(shorthandObservations)
            .where(eq(shorthandObservations.teamId, team))
        ).toHaveLength(0);
      });

      it('blocks a phrase whose readings conflict', async () => {
        await send(tsOn('2026-09-07'));
        vi.mocked(extractAttendance).mockImplementation(reading('AWAY'));
        await send(tsOn('2026-09-08'));
        await send(tsOn('2026-09-09'));
        expect(await rule()).toMatchObject({ state: 'blocked', blockedReason: 'conflict' });
        await send(tsOn('2026-09-10'));
        expect(extractAttendance).toHaveBeenCalledTimes(4);
      });

      it('blocks a learned phrase once its result is corrected', async () => {
        vi.stubEnv('SLACK_SHORTHAND_LEARNING_THRESHOLD', '1');
        await send(tsOn('2026-09-07'));
        const learned = tsOn('2026-09-08');
        await send(learned);
        expect(extractAttendance).toHaveBeenCalledTimes(1);
        const [imported] = await statusesOf(learned);

        await statusService.correctImportedStatus(userID, {
          statusId: imported.id,
          day: '2026-09-08',
          scope: 'day',
          status: 'FROM_HOME',
        });
        const [correction] = await db
          .select()
          .from(statusCorrections)
          .where(eq(statusCorrections.userId, userID));
        expect(await rule()).toMatchObject({
          state: 'blocked',
          blockedReason: 'correction',
          blockedByCorrectionId: correction.id,
          occurrences: 1,
          promotedAt: expect.any(Date),
        });
        expect(await observation(learned)).toMatchObject({ correctionId: correction.id });

        await send(tsOn('2026-09-09'));
        expect(extractAttendance).toHaveBeenCalledTimes(2);
        expect((await rule()).state).toBe('blocked');
      });

      it('never learns a phrase whose AI reading was corrected', async () => {
        const first = tsOn('2026-09-07');
        await send(first);
        const [imported] = await statusesOf(first);
        await statusService.correctImportedStatus(userID, {
          statusId: imported.id,
          day: '2026-09-07',
          scope: 'declaration',
          status: 'AWAY',
        });
        await send(tsOn('2026-09-08'));
        await send(tsOn('2026-09-09'));
        expect(await rule()).toMatchObject({ state: 'blocked', promotedAt: null });
      });

      it('drops the evidence of a deleted message', async () => {
        const first = tsOn('2026-09-07');
        await send(first);
        await enqueueSlackEvent({
          type: 'event_callback',
          team_id: team,
          event_id: `EvDeleted${first}`,
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel,
            deleted_ts: first,
            event_ts: tsOn('2026-09-07'),
            previous_message: { user: slackUser, ts: first },
          },
        });
        expect(await observation(first)).toBeUndefined();
        await send(tsOn('2026-09-08'));
        expect(await rule()).toBeUndefined();
      });
    });
  }
);
