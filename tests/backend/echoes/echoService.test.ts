import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Status } from '@/db/types';
import { statusEchoes } from '@/db/schema';
import { SlackApiError, SlackRateLimitError } from '@/lib/slack/client';

type EchoRow = typeof statusEchoes.$inferSelect;
type UserRow = {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
  profilePicture: string | null;
  slackTeamId: string | null;
};

const dialect = new PgDialect();

const store = vi.hoisted(() => ({
  echoes: [] as EchoRow[],
  statuses: [] as Status[],
  users: [] as UserRow[],
  activeTransactions: 0,
  txCount: 0,
  failOnTxNumber: null as number | null,
}));

function compileWhere(where?: SQL) {
  if (!where) return { sql: '', params: [] as unknown[] };
  return dialect.sqlToQuery(where);
}

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function filterEchoes(where?: SQL): EchoRow[] {
  const { sql, params } = compileWhere(where);
  if (!sql) return [...store.echoes];
  let rows = [...store.echoes];

  // Single-row lookup by primary key (lockEcho / update).
  const idMatch = sql.match(/"status_echoes"\."id" = \$(\d+)/);
  if (idMatch) {
    const id = Number(params[Number(idMatch[1]) - 1]);
    rows = rows.filter((row) => row.id === id);
  }

  // Filter by user_id when scoped to one person.
  const userMatch = sql.match(/"status_echoes"\."user_id" = \$(\d+)/);
  if (userMatch) {
    const userId = String(params[Number(userMatch[1]) - 1]);
    rows = rows.filter((row) => row.userId === userId);
  }

  // Filter by state.
  const stateMatch = sql.match(/"status_echoes"\."state" = \$(\d+)/);
  if (stateMatch) {
    const state = String(params[Number(stateMatch[1]) - 1]);
    rows = rows.filter((row) => row.state === state);
  }

  // Filter by post_on (< or =).
  const postOnLt = sql.match(/"status_echoes"\."post_on" < \$(\d+)/);
  if (postOnLt) {
    const day = String(params[Number(postOnLt[1]) - 1]);
    rows = rows.filter((row) => row.postOn < day);
  }
  const postOnEq = sql.match(/"status_echoes"\."post_on" = \$(\d+)/);
  if (postOnEq) {
    const day = String(params[Number(postOnEq[1]) - 1]);
    rows = rows.filter((row) => row.postOn === day);
  }

  // Filter by status_id is not null or IN (...).
  if (sql.includes('"status_echoes"."status_id" is not null')) {
    rows = rows.filter((row) => row.statusId !== null);
  }
  const statusIdIn = sql.match(/"status_echoes"\."status_id" in \(([^)]+)\)/);
  if (statusIdIn) {
    const ids = statusIdIn[1]
      .split(',')
      .map((placeholder) => Number(params[Number(placeholder.trim().slice(1)) - 1]));
    rows = rows.filter((row) => row.statusId !== null && ids.includes(row.statusId));
  }

  // Filter by next_attempt_at <= $n.
  const nextAttemptLte = sql.match(/"status_echoes"\."next_attempt_at" <= \$(\d+)/);
  if (nextAttemptLte) {
    const cutoff = asDate(params[Number(nextAttemptLte[1]) - 1]);
    rows = rows.filter((row) => row.nextAttemptAt <= cutoff);
  }

  // Filter by claimed_at is null or claimed_at <= $n.
  const claimedAtLte = sql.match(/"status_echoes"\."claimed_at" <= \$(\d+)/);
  if (claimedAtLte) {
    const cutoff = asDate(params[Number(claimedAtLte[1]) - 1]);
    const allowNull = sql.includes('"status_echoes"."claimed_at" is null');
    rows = rows.filter((row) =>
      row.claimedAt === null ? allowNull : row.claimedAt <= cutoff
    );
  }

  // Filter by deleted_in_slack_at is null.
  if (sql.includes('"status_echoes"."deleted_in_slack_at" is null')) {
    rows = rows.filter((row) => row.deletedInSlackAt === null);
  }

  // Filter by to_date >= $n.
  const toDateGte = sql.match(/"status_echoes"\."to_date" >= \$(\d+)/);
  if (toDateGte) {
    const day = String(params[Number(toDateGte[1]) - 1]);
    rows = rows.filter((row) => row.toDate >= day);
  }

  return rows;
}

function makeExecutor() {
  return {
    select(fields?: Record<string, unknown>) {
      return {
        from(table: unknown) {
          const tableName = getTableName(table as never);
          let joinedUsers = false;
          let whereClause: SQL | undefined;
          let ordered = false;

          const run = () => {
            if (tableName === 'status_echoes' && joinedUsers) {
              const { sql, params } = compileWhere(whereClause);
              const teamMatch = sql.match(/"users"\."slack_team_id" = \$(\d+)/);
              const teamId = teamMatch ? String(params[Number(teamMatch[1]) - 1]) : null;
              return store.echoes
                .flatMap((echo) => {
                  const user = store.users.find((u) => u.userId === echo.userId);
                  if (!user || (teamId && user.slackTeamId !== teamId)) return [];
                  return [
                    {
                      echo: { ...echo },
                      firstName: user.firstName,
                      lastName: user.lastName,
                      email: user.email,
                      profilePicture: user.profilePicture,
                    },
                  ];
                })
                .sort((a, b) => b.echo.id - a.echo.id);
            }
            if (tableName === 'status_echoes') {
              const rows = filterEchoes(whereClause).map((row) => ({ ...row }));
              if (ordered) rows.sort((a, b) => a.id - b.id);
              return fields && 'id' in fields && Object.keys(fields).length === 1
                ? rows.map((row) => ({ id: row.id }))
                : rows;
            }
            if (tableName === 'status') {
              const { sql, params } = compileWhere(whereClause);
              const userMatch = sql.match(/"status"\."user_id" = \$(\d+)/);
              const userId = userMatch ? String(params[Number(userMatch[1]) - 1]) : null;
              return store.statuses
                .filter((row) => (userId ? row.userID === userId : true))
                .map((row) => ({ ...row }));
            }
            if (tableName === 'users') {
              const { sql, params } = compileWhere(whereClause);
              const userMatch = sql.match(/"users"\."user_id" = \$(\d+)/);
              const userId = userMatch ? String(params[Number(userMatch[1]) - 1]) : null;
              return store.users
                .filter((row) => (userId ? row.userId === userId : true))
                .map((row) => ({ ...row }));
            }
            return [];
          };

          const builder: Record<string, unknown> = {
            innerJoin() {
              joinedUsers = true;
              return builder;
            },
            where(sql: SQL) {
              whereClause = sql;
              return builder;
            },
            orderBy() {
              ordered = true;
              return builder;
            },
            limit() {
              return builder;
            },
            for() {
              return builder;
            },
            then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
              return Promise.resolve(run()).then(resolve, reject);
            },
          };
          return builder;
        },
      };
    },
    update(table: unknown) {
      const tableName = getTableName(table as never);
      return {
        set(patch: Partial<EchoRow>) {
          return {
            where(whereClause: SQL) {
              const apply = () => {
                if (tableName !== 'status_echoes') return [];
                const matched = filterEchoes(whereClause);
                for (const match of matched) {
                  const index = store.echoes.findIndex((row) => row.id === match.id);
                  if (index !== -1) store.echoes[index] = { ...store.echoes[index], ...patch };
                }
                return matched.map((row) => ({ id: row.id }));
              };
              const result = apply();
              return {
                returning: () => Promise.resolve(result),
                then: (
                  resolve: (value: unknown) => unknown,
                  reject: (reason: unknown) => unknown
                ) => Promise.resolve(result).then(resolve, reject),
              };
            },
          };
        },
      };
    },
  };
}

vi.mock('@/db', () => {
  const executor = makeExecutor();
  return {
    db: {
      ...executor,
      async transaction<T>(fn: (tx: ReturnType<typeof makeExecutor>) => Promise<T>): Promise<T> {
        store.txCount += 1;
        const currentTx = store.txCount;
        const snapshot = store.echoes.map((row) => ({ ...row }));
        store.activeTransactions += 1;
        try {
          const result = await fn(makeExecutor());
          if (store.failOnTxNumber === currentTx) {
            throw new Error(`Simulated DB commit failure on tx #${currentTx}`);
          }
          return result;
        } catch (error) {
          store.echoes = snapshot;
          throw error;
        } finally {
          store.activeTransactions -= 1;
        }
      },
    },
  };
});

import {
  ECHO_METADATA_EVENT_TYPE,
  listSandboxEchoes,
  notPostedEchoStatusIds,
  runEchoJob,
  type EchoTransport,
} from '@/lib/services/echoService';

// Monday 2 November 2026 is in CET (UTC+1), so 07:00 Copenhagen is 06:00 UTC.
const monday = '2026-11-02';
const at = (iso: string) => new Date(iso);

const anna: UserRow = {
  userId: 'u-anna',
  firstName: 'Anna',
  lastName: 'Andersen',
  email: 'anna@example.com',
  profilePicture: 'https://avatars.slack-edge.com/anna.png',
  slackTeamId: 'T_LOCAL',
};

function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    id: 100,
    userID: anna.userId,
    status: 'FROM_HOME',
    details: 'Dentist at 10',
    emoji: '🏠',
    time: null,
    fromDate: monday,
    toDate: monday,
    sourceMessageKey: null,
    startsAt: null,
    endsAt: null,
    startsAtApproximate: false,
    endsAtApproximate: false,
    announcedAt: at('2026-10-30T10:00:00Z'),
    createdAt: '2026-10-30 10:00:00',
    ...overrides,
  };
}

function makeEcho(overrides: Partial<EchoRow> = {}): EchoRow {
  return {
    id: 1,
    statusId: 100,
    userId: anna.userId,
    postOn: monday,
    status: 'FROM_HOME',
    emoji: '🏠',
    details: 'Dentist at 10',
    fromDate: monday,
    toDate: monday,
    timeNote: null,
    state: 'scheduled',
    attempts: 0,
    nextAttemptAt: at('2026-10-30T10:00:00Z'),
    lastError: null,
    claimedAt: null,
    postNonce: null,
    claimedText: null,
    channelId: null,
    ts: null,
    postedText: null,
    postedAt: null,
    deletedInSlackAt: null,
    createdAt: at('2026-10-30T10:00:00Z'),
    ...overrides,
  };
}

type FakeSlackMessage = {
  channel: string;
  ts: string;
  text: string;
  postedAt: Date;
  metadata: Parameters<EchoTransport['post']>[0]['metadata'];
};

function createFakeSlack() {
  let seq = 0;
  const messages: FakeSlackMessage[] = [];
  const postCalls: Parameters<EchoTransport['post']>[0][] = [];
  const updateCalls: Parameters<EchoTransport['update']>[0][] = [];
  const findCalls: Parameters<NonNullable<EchoTransport['findPosted']>>[0][] = [];

  const postBehavior = {
    handler: null as ((input: Parameters<EchoTransport['post']>[0]) => Promise<{ channel: string; ts: string }>) | null,
  };
  const updateBehavior = {
    handler: null as ((input: Parameters<EchoTransport['update']>[0]) => Promise<void>) | null,
  };
  const findBehavior = {
    handler: null as
      | ((input: Parameters<NonNullable<EchoTransport['findPosted']>>[0]) => Promise<{ channel: string; ts: string; text?: string } | null>)
      | null,
  };

  const acceptMessage = (input: Parameters<EchoTransport['post']>[0], now = at('2026-11-02T06:05:01Z')) => {
    seq += 1;
    const ts = `${1793602800 + seq}.000100`;
    messages.push({ channel: input.channel, ts, text: input.text, postedAt: now, metadata: input.metadata });
    return { channel: input.channel, ts };
  };

  const transport: EchoTransport = {
    async post(input) {
      expect(store.activeTransactions).toBe(0);
      postCalls.push(input);
      if (postBehavior.handler) return postBehavior.handler(input);
      return acceptMessage(input);
    },
    async update(input) {
      expect(store.activeTransactions).toBe(0);
      updateCalls.push(input);
      if (updateBehavior.handler) return updateBehavior.handler(input);
      const existing = messages.find((m) => m.channel === input.channel && m.ts === input.ts);
      if (existing) existing.text = input.text;
    },
    async findPosted(input) {
      expect(store.activeTransactions).toBe(0);
      findCalls.push(input);
      if (findBehavior.handler) return findBehavior.handler(input);
      const match = messages.find(
        (m) =>
          m.channel === input.channel &&
          m.postedAt >= input.oldest &&
          m.metadata.event_type === ECHO_METADATA_EVENT_TYPE &&
          m.metadata.event_payload.echoId === input.echoId &&
          m.metadata.event_payload.nonce === input.nonce
      );
      return match ? { channel: match.channel, ts: match.ts, text: match.text } : null;
    },
  };

  return {
    transport,
    messages,
    postCalls,
    updateCalls,
    findCalls,
    acceptMessage,
    postBehavior,
    updateBehavior,
    findBehavior,
  };
}

beforeEach(() => {
  store.echoes = [];
  store.statuses = [];
  store.users = [{ ...anna }];
  store.activeTransactions = 0;
  store.txCount = 0;
  store.failOnTxNumber = null;
  vi.stubEnv('SLACK_CHANNEL_ID', 'C_ATTENDANCE');
  vi.stubEnv('SLACK_HISTORY_IMPORT_MODE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('echoService exactly-once posting', () => {
  it('claims before posting, calls Slack outside any DB transaction with nonce metadata, and records posted', async () => {
    const slack = createFakeSlack();
    store.statuses.push(makeStatus());
    store.echoes.push(makeEcho());

    const counts = await runEchoJob({ now: at('2026-11-02T06:05:00Z'), transport: slack.transport });

    expect(counts).toEqual({ posted: 1, retrying: 0, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.postCalls).toHaveLength(1);
    expect(slack.postCalls[0].metadata).toEqual({
      event_type: 'work_echo',
      event_payload: { echoId: 1, nonce: expect.any(String) },
    });
    expect(store.echoes[0]).toMatchObject({
      state: 'posted',
      channelId: 'C_ATTENDANCE',
      ts: slack.messages[0].ts,
      postedText: '🏠 *From Home*\n> Dentist at 10',
      attempts: 1,
      lastError: null,
      postNonce: slack.postCalls[0].metadata.event_payload.nonce,
    });
  });

  it('does not post a duplicate when a post times out after Slack accepted it', async () => {
    const slack = createFakeSlack();
    store.statuses.push(makeStatus());
    store.echoes.push(makeEcho());

    // Slack accepts the message, but the client aborts with a 10 s TimeoutError.
    slack.postBehavior.handler = async (input) => {
      slack.acceptMessage(input, at('2026-11-02T06:05:02Z'));
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };

    const firstRun = await runEchoJob({
      now: at('2026-11-02T06:05:00Z'),
      transport: slack.transport,
    });
    expect(firstRun).toEqual({ posted: 0, retrying: 1, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.postCalls).toHaveLength(1);
    expect(store.echoes[0]).toMatchObject({
      state: 'posting',
      ts: null,
      attempts: 1,
      lastError: 'post_timeout',
      claimedAt: at('2026-11-02T06:05:00Z'),
      postNonce: slack.postCalls[0].metadata.event_payload.nonce,
    });

    // Another run before the retry window leaves the in-flight row alone.
    const tooEarly = await runEchoJob({
      now: at('2026-11-02T06:06:00Z'),
      transport: slack.transport,
    });
    expect(tooEarly).toEqual({ posted: 0, retrying: 0, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.findCalls).toHaveLength(0);
    expect(slack.postCalls).toHaveLength(1);

    // Next run reconciles by nonce, adopts the existing ts, and does not post again.
    slack.postBehavior.handler = null;
    const secondRun = await runEchoJob({
      now: at('2026-11-02T06:10:00Z'),
      transport: slack.transport,
    });
    expect(secondRun).toEqual({ posted: 1, retrying: 0, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.findCalls).toHaveLength(1);
    expect(slack.findCalls[0]).toEqual({
      channel: 'C_ATTENDANCE',
      oldest: at('2026-11-02T06:04:00Z'), // claimedAt minus 60 s clock-skew buffer
      echoId: 1,
      nonce: slack.postCalls[0].metadata.event_payload.nonce,
    });
    expect(slack.postCalls).toHaveLength(1);
    expect(slack.messages).toHaveLength(1);
    expect(store.echoes[0]).toMatchObject({
      state: 'posted',
      channelId: 'C_ATTENDANCE',
      ts: slack.messages[0].ts,
      postedText: '🏠 *From Home*\n> Dentist at 10',
      lastError: null,
    });
  });

  it('reconciles instead of reposting if the DB commit fails after Slack accepted the post', async () => {
    const slack = createFakeSlack();
    store.statuses.push(makeStatus());
    store.echoes.push(makeEcho());
    // Tx 1 claims the row; Tx 2 tries to mark it posted and fails.
    store.failOnTxNumber = 2;

    const firstRun = await runEchoJob({
      now: at('2026-11-02T06:05:00Z'),
      transport: slack.transport,
    });
    expect(firstRun).toEqual({ posted: 0, retrying: 1, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.messages).toHaveLength(1);
    expect(store.echoes[0].state).toBe('posting');
    expect(store.echoes[0].ts).toBeNull();

    // Once the claim becomes stale (2 minutes later), the next run adopts the message without reposting.
    store.failOnTxNumber = null;
    const secondRun = await runEchoJob({
      now: at('2026-11-02T06:08:00Z'),
      transport: slack.transport,
    });
    expect(secondRun).toEqual({ posted: 1, retrying: 0, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.postCalls).toHaveLength(1);
    expect(slack.messages).toHaveLength(1);
    expect(store.echoes[0]).toMatchObject({
      state: 'posted',
      ts: slack.messages[0].ts,
    });
  });

  it('retries a post that definitely failed with a known Slack error or 429 rate limit', async () => {
    const slack = createFakeSlack();
    store.statuses.push(makeStatus());
    store.echoes.push(makeEcho());

    slack.postBehavior.handler = async () => {
      throw new SlackApiError('Slack chat.postMessage failed: not_in_channel', 'not_in_channel', 200);
    };

    const firstRun = await runEchoJob({
      now: at('2026-11-02T06:05:00Z'),
      transport: slack.transport,
    });
    expect(firstRun).toEqual({ posted: 0, retrying: 1, updated: 0, failed: 0, withdrawn: 0 });
    expect(store.echoes[0]).toMatchObject({
      state: 'scheduled',
      claimedAt: null,
      postNonce: null,
      claimedText: null,
      channelId: null,
      attempts: 1,
      lastError: 'not_in_channel',
      nextAttemptAt: at('2026-11-02T06:10:00Z'),
    });

    // Rate-limit failure uses Slack's Retry-After delay.
    slack.postBehavior.handler = async () => {
      throw new SlackRateLimitError(120);
    };
    const secondRun = await runEchoJob({
      now: at('2026-11-02T06:10:00Z'),
      transport: slack.transport,
    });
    expect(secondRun).toEqual({ posted: 0, retrying: 1, updated: 0, failed: 0, withdrawn: 0 });
    expect(store.echoes[0]).toMatchObject({
      state: 'scheduled',
      attempts: 2,
      lastError: 'ratelimited',
      nextAttemptAt: at('2026-11-02T06:12:00Z'),
    });

    // Recovery posts cleanly with a fresh nonce.
    slack.postBehavior.handler = null;
    const thirdRun = await runEchoJob({
      now: at('2026-11-02T06:12:00Z'),
      transport: slack.transport,
    });
    expect(thirdRun).toEqual({ posted: 1, retrying: 0, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.findCalls).toHaveLength(0);
    expect(slack.postCalls).toHaveLength(3);
    expect(slack.postCalls[2].metadata.event_payload.nonce).not.toBe(
      slack.postCalls[0].metadata.event_payload.nonce
    );
    expect(store.echoes[0]).toMatchObject({
      state: 'posted',
      attempts: 3,
      ts: slack.messages[0].ts,
    });
  });

  it('reconciles a stale posting row when absent from Slack and retries in the same run', async () => {
    const slack = createFakeSlack();
    store.statuses.push(makeStatus());
    store.echoes.push(
      makeEcho({
        state: 'posting',
        claimedAt: at('2026-11-02T06:00:00Z'),
        postNonce: 'crashed-nonce',
        claimedText: '🏠 *From Home*\n> Dentist at 10',
        channelId: 'C_ATTENDANCE',
        attempts: 1,
        nextAttemptAt: at('2026-11-02T06:02:00Z'),
      })
    );

    const counts = await runEchoJob({
      now: at('2026-11-02T06:10:00Z'),
      transport: slack.transport,
    });
    expect(counts).toEqual({ posted: 1, retrying: 0, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.findCalls).toHaveLength(1);
    expect(slack.findCalls[0].nonce).toBe('crashed-nonce');
    expect(slack.postCalls).toHaveLength(1);
    expect(slack.postCalls[0].metadata.event_payload.nonce).not.toBe('crashed-nonce');
    expect(store.echoes[0]).toMatchObject({
      state: 'posted',
      attempts: 2,
      ts: slack.messages[0].ts,
    });
  });

  it('adopts a stale posting row found in Slack and cancels it if the Declaration was removed meanwhile', async () => {
    const slack = createFakeSlack();
    // Declaration was deleted after the Echo was claimed and posted, so statusId is now null.
    store.echoes.push(
      makeEcho({
        statusId: null,
        state: 'posting',
        claimedAt: at('2026-11-02T06:00:00Z'),
        postNonce: 'orphan-nonce',
        claimedText: '🏠 *From Home*\n> Dentist at 10',
        channelId: 'C_ATTENDANCE',
        attempts: 1,
        nextAttemptAt: at('2026-11-02T06:02:00Z'),
      })
    );
    const posted = slack.acceptMessage(
      {
        channel: 'C_ATTENDANCE',
        text: '🏠 *From Home*\n> Dentist at 10',
        username: 'Anna Andersen',
        iconUrl: anna.profilePicture,
        metadata: {
          event_type: 'work_echo',
          event_payload: { echoId: 1, nonce: 'orphan-nonce' },
        },
      },
      at('2026-11-02T06:00:03Z')
    );

    const counts = await runEchoJob({
      now: at('2026-11-02T06:10:00Z'),
      transport: slack.transport,
    });
    expect(counts).toEqual({ posted: 1, retrying: 0, updated: 1, failed: 0, withdrawn: 0 });
    expect(slack.postCalls).toHaveLength(0);
    expect(slack.updateCalls).toEqual([
      {
        channel: 'C_ATTENDANCE',
        ts: posted.ts,
        text: '~🏠 From Home~ · *Cancelled*\n> ~Dentist at 10~',
      },
    ]);
    expect(store.echoes[0]).toMatchObject({
      state: 'posted',
      ts: posted.ts,
      postedText: '~🏠 From Home~ · *Cancelled*\n> ~Dentist at 10~',
    });
  });

  it('fails safely without reposting when channel history cannot be read (missing_scope)', async () => {
    const slack = createFakeSlack();
    const declaration = makeStatus();
    store.statuses.push(declaration);
    store.echoes.push(
      makeEcho({
        state: 'posting',
        claimedAt: at('2026-11-02T06:00:00Z'),
        postNonce: 'unverifiable-nonce',
        claimedText: '🏠 *From Home*\n> Dentist at 10',
        channelId: 'C_ATTENDANCE',
        attempts: 1,
        nextAttemptAt: at('2026-11-02T06:02:00Z'),
      })
    );
    slack.findBehavior.handler = async () => {
      throw new SlackApiError('Slack conversations.history failed: missing_scope', 'missing_scope', 200);
    };

    const counts = await runEchoJob({
      now: at('2026-11-02T06:10:00Z'),
      transport: slack.transport,
    });
    expect(counts).toEqual({ posted: 0, retrying: 0, updated: 0, failed: 1, withdrawn: 0 });
    expect(slack.postCalls).toHaveLength(0);
    expect(store.echoes[0]).toMatchObject({ state: 'failed', lastError: 'missing_scope' });
    expect(await notPostedEchoStatusIds([declaration], at('2026-11-02T06:15:00Z'))).toEqual(
      new Set([declaration.id])
    );
  });

  it('keeps state=posting without reposting on transient history lookup failure', async () => {
    const slack = createFakeSlack();
    store.statuses.push(makeStatus());
    store.echoes.push(
      makeEcho({
        state: 'posting',
        claimedAt: at('2026-11-02T06:00:00Z'),
        postNonce: 'transient-nonce',
        claimedText: '🏠 *From Home*\n> Dentist at 10',
        channelId: 'C_ATTENDANCE',
        attempts: 1,
        nextAttemptAt: at('2026-11-02T06:02:00Z'),
      })
    );
    slack.findBehavior.handler = async () => {
      throw new TypeError('fetch failed');
    };

    const counts = await runEchoJob({
      now: at('2026-11-02T06:10:00Z'),
      transport: slack.transport,
    });
    expect(counts).toEqual({ posted: 0, retrying: 1, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.postCalls).toHaveLength(0);
    expect(store.echoes[0]).toMatchObject({
      state: 'posting',
      postNonce: 'transient-nonce',
      lastError: 'post_failed',
      nextAttemptAt: at('2026-11-02T06:15:00Z'),
    });
  });

  it('stops claiming new Echoes when the time budget is exhausted', async () => {
    const slack = createFakeSlack();
    store.statuses.push(
      makeStatus({ id: 101 }),
      makeStatus({ id: 102, announcedAt: at('2026-10-30T10:01:00Z') }),
      makeStatus({ id: 103, announcedAt: at('2026-10-30T10:02:00Z') })
    );
    // Use three separate users so each Echo is independently active.
    store.users.push(
      { ...anna, userId: 'u-2', email: 'u2@example.com' },
      { ...anna, userId: 'u-3', email: 'u3@example.com' }
    );
    store.statuses[1].userID = 'u-2';
    store.statuses[2].userID = 'u-3';
    store.echoes.push(
      makeEcho({ id: 1, statusId: 101, userId: anna.userId }),
      makeEcho({ id: 2, statusId: 102, userId: 'u-2' }),
      makeEcho({ id: 3, statusId: 103, userId: 'u-3' })
    );

    let elapsed = 0;
    slack.postBehavior.handler = async (input) => {
      elapsed += 25_000;
      return slack.acceptMessage(input);
    };

    const counts = await runEchoJob({
      now: at('2026-11-02T06:05:00Z'),
      transport: slack.transport,
      timeBudgetMs: 45_000,
      elapsedMs: () => elapsed,
    });

    expect(counts).toEqual({ posted: 2, retrying: 0, updated: 0, failed: 0, withdrawn: 0 });
    expect(slack.postCalls).toHaveLength(2);
    expect(store.echoes.map((e) => e.state)).toEqual(['posted', 'posted', 'scheduled']);
  });

  it('never posts cancelled or expired Echoes, and flags expired unposted ones only for the person', async () => {
    const slack = createFakeSlack();
    const expiredActive = makeStatus({
      id: 201,
      fromDate: '2026-11-02',
      toDate: '2026-11-02',
    });
    const replacedToday = makeStatus({
      id: 202,
      fromDate: '2026-11-03',
      toDate: '2026-11-03',
      announcedAt: at('2026-11-01T08:00:00Z'),
    });
    const newerInOffice = makeStatus({
      id: 203,
      status: 'IN_OFFICE',
      fromDate: '2026-11-03',
      toDate: '2026-11-03',
      announcedAt: at('2026-11-02T08:00:00Z'),
    });
    store.statuses.push(expiredActive, replacedToday, newerInOffice);
    store.echoes.push(
      // Yesterday's active Echo: expired -> failed.
      makeEcho({ id: 1, statusId: 201, postOn: '2026-11-02', fromDate: '2026-11-02', toDate: '2026-11-02' }),
      // Yesterday's removed Declaration: expired -> withdrawn.
      makeEcho({ id: 2, statusId: null, postOn: '2026-11-02', fromDate: '2026-11-02', toDate: '2026-11-02' }),
      // Today's Echo whose day was replaced by IN_OFFICE: cancelled -> never posted.
      makeEcho({ id: 3, statusId: 202, postOn: '2026-11-03', fromDate: '2026-11-03', toDate: '2026-11-03' }),
      // Today's Echo whose Declaration was deleted: statusId is null -> never posted.
      makeEcho({ id: 4, statusId: null, postOn: '2026-11-03', fromDate: '2026-11-03', toDate: '2026-11-03' }),
      // Yesterday's stale `posting` row confirmed absent from Slack: reconciled -> expired -> failed.
      makeEcho({
        id: 5,
        statusId: 201,
        postOn: '2026-11-02',
        fromDate: '2026-11-02',
        toDate: '2026-11-02',
        state: 'posting',
        claimedAt: at('2026-11-02T20:00:00Z'),
        postNonce: 'yesterday-nonce',
        claimedText: '🏠 *From Home*',
        channelId: 'C_ATTENDANCE',
        nextAttemptAt: at('2026-11-02T20:02:00Z'),
      })
    );

    // Before the Tuesday cron runs, expired `posting` and `scheduled` echoes already appear as not posted.
    expect(
      await notPostedEchoStatusIds([expiredActive, replacedToday, newerInOffice], at('2026-11-03T06:05:00Z'))
    ).toEqual(new Set([201]));

    const counts = await runEchoJob({
      now: at('2026-11-03T06:05:00Z'),
      transport: slack.transport,
    });

    expect(counts).toEqual({ posted: 0, retrying: 0, updated: 0, failed: 2, withdrawn: 1 });
    expect(slack.postCalls).toHaveLength(0);
    expect(store.echoes.find((e) => e.id === 1)?.state).toBe('failed');
    expect(store.echoes.find((e) => e.id === 2)?.state).toBe('withdrawn');
    expect(store.echoes.find((e) => e.id === 3)?.state).toBe('scheduled');
    expect(store.echoes.find((e) => e.id === 4)?.state).toBe('scheduled');
    expect(store.echoes.find((e) => e.id === 5)?.state).toBe('failed');
  });

  it('updates posted Echoes outside any DB transaction and marks deletedInSlackAt on message_not_found', async () => {
    const slack = createFakeSlack();
    store.echoes.push(
      makeEcho({
        id: 1,
        statusId: null,
        state: 'posted',
        channelId: 'C_ATTENDANCE',
        ts: '1793602801.000100',
        postedText: '🏠 *From Home*\n> Dentist at 10',
        postedAt: at('2026-11-02T06:05:00Z'),
      }),
      makeEcho({
        id: 2,
        statusId: null,
        state: 'posted',
        channelId: 'C_ATTENDANCE',
        ts: '1793602802.000100',
        postedText: '🏠 *From Home*',
        postedAt: at('2026-11-02T06:05:00Z'),
      })
    );

    slack.updateBehavior.handler = async (input) => {
      if (input.ts === '1793602802.000100') {
        throw new SlackApiError('Slack chat.update failed: message_not_found', 'message_not_found', 200);
      }
    };

    const counts = await runEchoJob({
      now: at('2026-11-02T08:00:00Z'),
      transport: slack.transport,
    });
    expect(counts).toEqual({ posted: 0, retrying: 0, updated: 1, failed: 0, withdrawn: 0 });
    expect(slack.updateCalls).toHaveLength(2);
    expect(store.echoes[0].postedText).toBe('~🏠 From Home~ · *Cancelled*\n> ~Dentist at 10~');
    expect(store.echoes[1].deletedInSlackAt).toEqual(at('2026-11-02T08:00:00Z'));
  });

  it('lists both scheduled and posting Sandbox Echoes as waiting', async () => {
    store.echoes.push(
      makeEcho({ id: 1, state: 'scheduled', postOn: '2026-11-03' }),
      makeEcho({ id: 2, state: 'posting', postOn: '2026-11-02', claimedAt: at('2026-11-02T06:00:00Z') }),
      makeEcho({
        id: 3,
        state: 'posted',
        postOn: '2026-11-02',
        postedText: '🏠 *From Home*',
        postedAt: at('2026-11-02T06:05:00Z'),
      })
    );

    const listed = await listSandboxEchoes();
    expect(listed.posted).toHaveLength(1);
    expect(listed.waiting.map((row) => row.id)).toEqual([2, 1]);
  });
});
