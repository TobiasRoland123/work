import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { slackMessages, status, users } from '@/db/schema';

type FakeInboxRow = {
  messageKey: string;
  teamId: string;
  channelId: string;
  messageTs: string;
  revision: string;
  slackUserId: string | null;
  text: string | null;
  reviewText: string | null;
  state: string;
  attempts: number;
  nextAttemptAt: Date;
  receivedAt: Date;
  outcome: unknown;
  convertedToStatus: boolean | null;
  processedAt: Date | null;
};

const state = vi.hoisted(() => ({
  nowMs: Date.parse('2026-11-04T09:00:00Z'),
  rows: [] as FakeInboxRow[],
  lockedKeys: new Set<string>(),
  extract: vi.fn(),
  reportError: vi.fn(),
  reportEvent: vi.fn(),
  invalidate: vi.fn(),
  broadcast: vi.fn(),
  syncUserEchoes: vi.fn(),
  runHealthCheck: vi.fn(),
}));

function dueUnlockedPending(nowMs: number) {
  return state.rows
    .filter(
      (row) =>
        row.state === 'pending' &&
        row.nextAttemptAt.getTime() <= nowMs &&
        !state.lockedKeys.has(row.messageKey)
    )
    .sort(
      (a, b) =>
        a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() ||
        a.receivedAt.getTime() - b.receivedAt.getTime()
    );
}

vi.mock('@/db', () => {
  // Tracks which row the current claim/commit transaction is operating on.
  let activeKey: string | null = null;

  const makeTx = () => {
    let isClaimSelect = false;
    return {
      select: () => ({
        from: (table: unknown) => {
          if (table === users) {
            return {
              where: () => ({
                for: async () => [{ id: 'user-1' }],
                limit: async () => [{ id: 'user-1' }],
              }),
            };
          }
          if (table === slackMessages) {
            return {
              where: () => ({
                orderBy: () => ({
                  limit: () => ({
                    for: async () => {
                      isClaimSelect = true;
                      const candidate = dueUnlockedPending(state.nowMs)[0];
                      if (!candidate) return [];
                      activeKey = candidate.messageKey;
                      return [{ ...candidate }];
                    },
                  }),
                }),
                for: async () => {
                  isClaimSelect = false;
                  const row = state.rows.find((r) => r.messageKey === activeKey);
                  return row ? [{ ...row }] : [];
                },
              }),
            };
          }
          return {
            where: () => Promise.resolve([]),
          };
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Partial<FakeInboxRow>) => ({
          where: async () => {
            if (table !== slackMessages || !activeKey) return;
            const row = state.rows.find((r) => r.messageKey === activeKey);
            if (!row) return;
            Object.assign(row, patch);
            if (!isClaimSelect && patch.state && patch.state !== 'pending') {
              activeKey = null;
            }
          },
        }),
      }),
      delete: () => ({
        where: () => ({
          returning: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: () => ({
          returning: async () => (table === status ? [{ id: 1, userID: 'user-1' }] : []),
          onConflictDoNothing: async () => [],
        }),
      }),
    };
  };

  return {
    db: {
      transaction: vi.fn(async (cb: (tx: ReturnType<typeof makeTx>) => Promise<unknown>) =>
        cb(makeTx())
      ),
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => (table === users ? [{ id: 'user-1' }] : []),
          }),
        }),
      }),
      update: (table: unknown) => ({
        set: (patch: Partial<FakeInboxRow>) => ({
          where: () => {
            const applyExpired = () => {
              if (table !== slackMessages) return [];
              const cutoff = state.nowMs - 86_400_000;
              const matched = state.rows.filter(
                (row) => row.state === 'pending' && row.receivedAt.getTime() <= cutoff
              );
              for (const row of matched) Object.assign(row, patch);
              return matched.map((row) => ({
                messageKey: row.messageKey,
                revision: row.revision,
                attempts: row.attempts,
              }));
            };
            const applyFailure = () => {
              if (table !== slackMessages || !activeKey) return;
              const row = state.rows.find(
                (r) => r.messageKey === activeKey && r.state === 'pending'
              );
              if (row) Object.assign(row, patch);
              activeKey = null;
            };
            return {
              returning: async () => applyExpired(),
              then: (resolve: (value: unknown) => unknown) => {
                applyFailure();
                return Promise.resolve(undefined).then(resolve);
              },
            };
          },
        }),
      }),
    },
  };
});

vi.mock('@/lib/observability', () => ({
  reportError: state.reportError,
  reportEvent: state.reportEvent,
}));
vi.mock('@/lib/services/weekOverviewCache', () => ({
  invalidateWeekOverview: state.invalidate,
}));
vi.mock('@/lib/status/broadcast', () => ({
  broadcastStatusUpdated: state.broadcast,
}));
vi.mock('@/lib/services/echoService', () => ({
  markEchoDeletedInSlack: async () => false,
  syncUserEchoes: state.syncUserEchoes,
}));
vi.mock('@/lib/slack/attendance-context', () => ({
  AttendanceContextPendingError: class extends Error {},
  loadAttendanceContext: async () => ({ entries: [], sourceIds: {} }),
}));
vi.mock('@/lib/slack/learned-shorthand', () => ({
  readLearnedShorthand: async () => ({
    phrase: null,
    learnedShorthandId: null,
    template: null,
    extraction: null,
  }),
  templateFromExtraction: () => null,
  recordShorthandObservation: async () => {},
  forgetShorthandObservation: async () => {},
  learningThreshold: () => null,
}));
vi.mock('@/lib/slack/message-processing', () => ({
  recordSlackMessageProcessing: async () => {},
}));
vi.mock('@/lib/slack/ai-usage', () => ({
  createSlackAiUsageRecorder: () => ({}),
}));
vi.mock('@/lib/slack/extraction', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/slack/extraction')>()),
  extractAttendance: state.extract,
  statusRows: () => [
    {
      status: 'FROM_HOME',
      details: null,
      fromDate: '2026-11-04',
      toDate: '2026-11-04',
      startsAt: null,
      endsAt: null,
      startsAtApproximate: false,
      endsAtApproximate: false,
    },
  ],
  descriptionRows: () => [],
  slackMentionIds: () => [],
}));
vi.mock('@/lib/health', () => ({
  runHealthCheck: state.runHealthCheck,
}));

import {
  CLAIM_LEASE_MS,
  cleanupExpiredSlackMessages,
  processSlackInbox,
  SWEEPER_BATCH_SIZE,
  SWEEPER_TIME_BUDGET_MS,
} from '@/lib/slack/inbox';
import { GET as sweeperRoute } from '@/app/api/slack/process/route';

function makeRow(index: number, overrides: Partial<FakeInboxRow> = {}): FakeInboxRow {
  const ts = `179378000${index}.000001`;
  const receivedAt = new Date(state.nowMs - (30 - index) * 60_000);
  return {
    messageKey: `T1:C1:${ts}`,
    teamId: 'T1',
    channelId: 'C1',
    messageTs: ts,
    revision: ts,
    slackUserId: 'U1',
    text: `wfh ${index}`,
    reviewText: `wfh ${index}`,
    state: 'pending',
    attempts: 0,
    nextAttemptAt: receivedAt,
    receivedAt,
    outcome: null,
    convertedToStatus: null,
    processedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.nowMs = Date.parse('2026-11-04T09:00:00Z');
  state.rows = [];
  state.lockedKeys.clear();
  state.extract.mockResolvedValue({
    decision: 'apply',
    reason: 'clear',
    intervals: [{ status: 'FROM_HOME' }],
  });
  state.runHealthCheck.mockResolvedValue({ status: 'ok', alerts: [], counts: {} });
  vi.stubEnv('CRON_SECRET', 'sweeper-secret');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Slack inbox sweeper', () => {
  it('picks up an old stuck pending row and applies it', async () => {
    const stuck = makeRow(1, {
      receivedAt: new Date(state.nowMs - 45 * 60_000),
      nextAttemptAt: new Date(state.nowMs - 45 * 60_000),
    });
    state.rows.push(stuck);

    const counts = await processSlackInbox(SWEEPER_BATCH_SIZE, undefined, undefined, {
      timeBudgetMs: SWEEPER_TIME_BUDGET_MS,
      now: () => state.nowMs,
    });

    expect(counts).toEqual({ applied: 1, review: 0, ignored: 0, retried: 0, superseded: 0 });
    expect(stuck.state).toBe('applied');
    expect(stuck.text).toBeNull();
    expect(state.extract).toHaveBeenCalledOnce();
  });

  it('respects the batch size and processes oldest due rows first', async () => {
    const rows = [1, 2, 3, 4, 5].map((n) => makeRow(n));
    // Insert out of order to verify oldest nextAttemptAt wins.
    state.rows.push(rows[4], rows[2], rows[0], rows[3], rows[1]);

    const counts = await processSlackInbox(3, undefined, undefined, {
      timeBudgetMs: SWEEPER_TIME_BUDGET_MS,
      now: () => state.nowMs,
    });

    expect(counts.applied).toBe(3);
    expect(rows[0].state).toBe('applied');
    expect(rows[1].state).toBe('applied');
    expect(rows[2].state).toBe('applied');
    expect(rows[3].state).toBe('pending');
    expect(rows[4].state).toBe('pending');
  });

  it('respects the time budget and stops before starting another row', async () => {
    const rows = [1, 2, 3, 4].map((n) => makeRow(n));
    state.rows.push(...rows);

    state.extract.mockImplementation(async () => {
      state.nowMs += 20_000;
      return { decision: 'apply', reason: 'clear', intervals: [{ status: 'FROM_HOME' }] };
    });

    const counts = await processSlackInbox(SWEEPER_BATCH_SIZE, undefined, undefined, {
      timeBudgetMs: 35_000,
      now: () => state.nowMs,
    });

    // Row 1 starts at t=0 (finishes t=20s), row 2 starts at t=20s (finishes t=40s),
    // row 3 sees 40s >= 35s and is not claimed.
    expect(counts.applied).toBe(2);
    expect(rows[0].state).toBe('applied');
    expect(rows[1].state).toBe('applied');
    expect(rows[2].state).toBe('pending');
    expect(rows[3].state).toBe('pending');
  });

  it('skips rows under an active lease or held by a concurrent worker', async () => {
    const leased = makeRow(1, {
      nextAttemptAt: new Date(state.nowMs + CLAIM_LEASE_MS),
    });
    const locked = makeRow(2, {
      nextAttemptAt: new Date(state.nowMs - 60_000),
    });
    const due = makeRow(3, {
      nextAttemptAt: new Date(state.nowMs - 30_000),
    });
    state.lockedKeys.add(locked.messageKey);
    state.rows.push(leased, locked, due);

    let leasedDuringExtraction: Date | undefined;
    state.extract.mockImplementationOnce(async () => {
      leasedDuringExtraction = due.nextAttemptAt;
      // A concurrent sweep running right now must see zero claimable rows.
      const concurrent = await processSlackInbox(SWEEPER_BATCH_SIZE, undefined, undefined, {
        timeBudgetMs: SWEEPER_TIME_BUDGET_MS,
        now: () => state.nowMs,
      });
      expect(concurrent).toEqual({ applied: 0, review: 0, ignored: 0, retried: 0, superseded: 0 });
      return { decision: 'apply', reason: 'clear', intervals: [{ status: 'FROM_HOME' }] };
    });

    const counts = await processSlackInbox(SWEEPER_BATCH_SIZE, undefined, undefined, {
      timeBudgetMs: SWEEPER_TIME_BUDGET_MS,
      now: () => state.nowMs,
    });

    expect(counts.applied).toBe(1);
    expect(leasedDuringExtraction?.getTime()).toBe(state.nowMs + CLAIM_LEASE_MS);
    expect(due.state).toBe('applied');
    expect(leased.state).toBe('pending');
    expect(locked.state).toBe('pending');
  });

  it('reports gave-up transitions to review via reportError / reportEvent and continues batch', async () => {
    const alreadyExhausted = makeRow(1, { attempts: 5 });
    const fifthFailure = makeRow(2, { attempts: 4 });
    const healthy = makeRow(3, { attempts: 0 });
    state.rows.push(alreadyExhausted, fifthFailure, healthy);

    const failure = new Error('gateway timeout');
    state.extract.mockRejectedValueOnce(failure).mockResolvedValueOnce({
      decision: 'apply',
      reason: 'clear',
      intervals: [{ status: 'FROM_HOME' }],
    });

    const counts = await processSlackInbox(SWEEPER_BATCH_SIZE, undefined, undefined, {
      timeBudgetMs: SWEEPER_TIME_BUDGET_MS,
      now: () => state.nowMs,
    });

    expect(counts).toEqual({ applied: 1, review: 2, ignored: 0, retried: 0, superseded: 0 });
    expect(alreadyExhausted.state).toBe('review');
    expect(fifthFailure.state).toBe('review');
    expect(healthy.state).toBe('applied');

    expect(state.reportEvent).toHaveBeenCalledWith(
      'slack_inbox_gave_up',
      expect.objectContaining({
        messageKey: alreadyExhausted.messageKey,
        reason: 'processing_failed',
        attempts: 5,
      }),
      { level: 'error' }
    );
    expect(state.reportError).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        event: 'slack_inbox_gave_up',
        messageKey: fifthFailure.messageKey,
        outcome: 'review',
        attempt: 5,
      })
    );
  });

  it('reports 24h expired pending rows via reportEvent', async () => {
    const expired = makeRow(1, {
      receivedAt: new Date(state.nowMs - 86_500_000),
      nextAttemptAt: new Date(state.nowMs - 86_500_000),
      attempts: 2,
    });
    state.rows.push(expired);

    const count = await cleanupExpiredSlackMessages(new Date(state.nowMs));

    expect(count).toBe(1);
    expect(expired.state).toBe('review');
    expect(state.reportEvent).toHaveBeenCalledWith(
      'slack_inbox_gave_up',
      expect.objectContaining({
        messageKey: expired.messageKey,
        reason: 'processing_expired',
        attempts: 2,
      }),
      { level: 'error' }
    );
  });

  it('runs the sweeper route with CRON_SECRET, reports sweep + health, and survives health errors', async () => {
    state.rows.push(makeRow(1));
    state.runHealthCheck.mockRejectedValueOnce(new Error('health query blip'));

    const response = await sweeperRoute(
      new Request('https://work.example/api/slack/process', {
        headers: { authorization: 'Bearer sweeper-secret' },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      applied: 1,
      review: 0,
      ignored: 0,
      retried: 0,
      superseded: 0,
    });
    expect(state.reportEvent).toHaveBeenCalledWith(
      'slack_inbox_sweep',
      expect.objectContaining({ route: '/api/slack/process', outcome: 'ok', applied: 1 })
    );
    expect(state.reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        event: 'health_check',
        route: '/api/slack/process',
        outcome: 'failed',
      })
    );
  });
});
