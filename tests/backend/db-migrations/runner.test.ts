import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireAdvisoryLock,
  assertSafeMigrationUrl,
  deployDecision,
  findOrphanMigrationFiles,
  LOCK_KEY,
  MigrationError,
  pendingMigrations,
  readMigrations,
  resolveMigrationConnectionString,
  withAdvisoryLock,
  type MigrationFile,
  type Queryable,
} from '@/lib/db-migrations/runner';

const migration = (tag: string, when: number, hash = `hash_${tag}`): MigrationFile => ({
  tag,
  when,
  hash,
  statements: [],
});
const all = [migration('0001_a', 100), migration('0002_b', 200), migration('0003_c', 300)];

describe('pendingMigrations', () => {
  it('returns the migrations after the ledger’s latest entry when checksums match', () => {
    expect(
      pendingMigrations(all, [{ hash: 'hash_0001_a', createdAt: 100 }]).map((m) => m.tag)
    ).toEqual(['0002_b', '0003_c']);
    expect(
      pendingMigrations(all, [
        { hash: 'hash_0001_a', createdAt: 100 },
        { hash: 'hash_0002_b', createdAt: 200 },
        { hash: 'hash_0003_c', createdAt: 300 },
      ])
    ).toEqual([]);
  });

  it('refuses to replay history when the database has no ledger', () => {
    expect(() => pendingMigrations(all, [])).toThrow(MigrationError);
    expect(() => pendingMigrations(all, [])).toThrow(/pnpm db:baseline/);
  });

  it('refuses a ledger that points at a migration this branch does not have', () => {
    expect(() => pendingMigrations(all, [{ hash: 'x', createdAt: 250 }])).toThrow(/ahead/);
  });

  it('detects a checksum mismatch on the latest applied migration', () => {
    expect(() =>
      pendingMigrations(all, [
        { hash: 'hash_0001_a', createdAt: 100 },
        { hash: 'tampered_hash', createdAt: 200 },
      ])
    ).toThrow(MigrationError);
    expect(() =>
      pendingMigrations(all, [
        { hash: 'hash_0001_a', createdAt: 100 },
        { hash: 'tampered_hash', createdAt: 200 },
      ])
    ).toThrow(/Checksum mismatch.*0002_b.*tampered_hash.*hash_0002_b/);
  });

  it('detects a checksum mismatch on an earlier applied migration', () => {
    expect(() =>
      pendingMigrations(all, [
        { hash: 'old_hash', createdAt: 100 },
        { hash: 'hash_0002_b', createdAt: 200 },
        { hash: 'hash_0003_c', createdAt: 300 },
      ])
    ).toThrow(/Checksum mismatch.*0001_a.*old_hash.*hash_0001_a/);
  });
});

describe('readMigrations & findOrphanMigrationFiles', () => {
  let folder: string | undefined;

  afterEach(() => {
    if (folder) rmSync(folder, { recursive: true, force: true });
    folder = undefined;
  });

  function fixture(secondTimestamp = 200) {
    folder = mkdtempSync(path.join(tmpdir(), 'work-migration-unit-'));
    mkdirSync(path.join(folder, 'meta'));
    writeFileSync(
      path.join(folder, 'meta/_journal.json'),
      JSON.stringify({
        entries: [
          { tag: '0001_a', when: 100, breakpoints: true },
          { tag: '0002_b', when: secondTimestamp, breakpoints: true },
        ],
      })
    );
    writeFileSync(
      path.join(folder, '0001_a.sql'),
      'SELECT 1;--> statement-breakpoint\n \n--> statement-breakpointSELECT 2;'
    );
    writeFileSync(path.join(folder, '0002_b.sql'), 'SELECT 3;');
    return folder;
  }

  it('keeps each journal entry paired with its SQL and content hash, omitting empty statements', () => {
    expect(readMigrations(fixture())).toEqual([
      {
        tag: '0001_a',
        when: 100,
        hash: '68f59c05d5ef3dd84f92fc63c0a5d5803b643d3f9ff04b980b576523d5ba2fc3',
        statements: ['SELECT 1;', 'SELECT 2;'],
      },
      {
        tag: '0002_b',
        when: 200,
        hash: '6d51e258cb323b98bf07dd6658c78c08adaf998a8e717f85e02d9c7ce869608b',
        statements: ['SELECT 3;'],
      },
    ]);
  });

  it.each([99, 100])('refuses a non-increasing journal timestamp %s', (timestamp) => {
    expect(() => readMigrations(fixture(timestamp))).toThrow('0002_b is not newer than 0001_a');
  });

  it('fails rather than silently omitting a missing SQL file', () => {
    const migrationsFolder = fixture();
    rmSync(path.join(migrationsFolder, '0002_b.sql'));
    expect(() => readMigrations(migrationsFolder)).toThrow(/0002_b\.sql/);
  });

  it('reports orphan SQL files not referenced by the journal', () => {
    const migrationsFolder = fixture();
    writeFileSync(path.join(migrationsFolder, '0003_orphan.sql'), 'SELECT 4;');
    expect(findOrphanMigrationFiles(migrationsFolder)).toEqual(['0003_orphan.sql']);
  });

  it('confirms the repository db/ folder has no orphan SQL files and a valid journal', () => {
    expect(findOrphanMigrationFiles('./db')).toEqual([]);
    expect(readMigrations('./db').length).toBeGreaterThan(0);
  });
});

describe('assertSafeMigrationUrl & resolveMigrationConnectionString', () => {
  const directUrl = 'postgresql://user:pass@db.example.supabase.co:5432/postgres';
  const sessionPoolerUrl = 'postgres://user:pass@aws-0-eu-central-1.pooler.supabase.com:5432/postgres';
  const defaultPortUrl = 'postgresql://user:pass@db.example.com/postgres';
  const txPoolerUrl = 'postgresql://user:pass@aws-0-eu-central-1.pooler.supabase.com:6543/postgres';
  const pgBouncerUrl =
    'postgresql://user:pass@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?pgbouncer=true';

  it('accepts direct, session-pooler, and default-port PostgreSQL URLs', () => {
    expect(assertSafeMigrationUrl(directUrl)).toBe(directUrl);
    expect(assertSafeMigrationUrl(sessionPoolerUrl)).toBe(sessionPoolerUrl);
    expect(assertSafeMigrationUrl(defaultPortUrl)).toBe(defaultPortUrl);
  });

  it('refuses port 6543 (Supabase transaction pooler) with a clear error', () => {
    expect(() => assertSafeMigrationUrl(txPoolerUrl)).toThrow(MigrationError);
    expect(() => assertSafeMigrationUrl(txPoolerUrl)).toThrow(/6543/);
    expect(() => assertSafeMigrationUrl(txPoolerUrl)).toThrow(/transaction pooler/i);
  });

  it('refuses pgbouncer=true URLs', () => {
    expect(() => assertSafeMigrationUrl(pgBouncerUrl)).toThrow(MigrationError);
    expect(() => assertSafeMigrationUrl(pgBouncerUrl)).toThrow(/pgbouncer=true/);
  });

  it('rejects empty, malformed, and non-postgres URLs without leaking credentials', () => {
    expect(() => assertSafeMigrationUrl('   ')).toThrow(MigrationError);
    expect(() => assertSafeMigrationUrl('not-a-url-secret-password')).toThrow(MigrationError);
    expect(() => assertSafeMigrationUrl('not-a-url-secret-password')).not.toThrow(/secret-password/);
    expect(() => assertSafeMigrationUrl('https://example.com/db')).toThrow(/postgres:\/\//);
  });

  it('requires DATABASE_MIGRATION_URL in production with no fallback to DATABASE_URL', () => {
    expect(
      resolveMigrationConnectionString({ DATABASE_MIGRATION_URL: directUrl }, 'production')
    ).toBe(directUrl);
    expect(() =>
      resolveMigrationConnectionString({ DATABASE_URL: directUrl }, 'production')
    ).toThrow(/DATABASE_MIGRATION_URL/);
    expect(() =>
      resolveMigrationConnectionString({ NEXT_PUBLIC_DATABASE_URL: directUrl }, 'production')
    ).toThrow(/DATABASE_MIGRATION_URL/);
  });

  it('falls back to DATABASE_URL outside production, but never NEXT_PUBLIC_DATABASE_URL', () => {
    expect(
      resolveMigrationConnectionString(
        { DATABASE_MIGRATION_URL: directUrl, DATABASE_URL: sessionPoolerUrl },
        'preview'
      )
    ).toBe(directUrl);
    expect(resolveMigrationConnectionString({ DATABASE_URL: directUrl }, 'preview')).toBe(
      directUrl
    );
    expect(() =>
      resolveMigrationConnectionString({ NEXT_PUBLIC_DATABASE_URL: directUrl }, 'preview')
    ).toThrow(MigrationError);
    expect(() =>
      resolveMigrationConnectionString({ DATABASE_URL: txPoolerUrl }, 'preview')
    ).toThrow(/6543/);
  });
});

describe('deployDecision', () => {
  const directUrl = 'postgresql://user:pass@db.example.com:5432/work';
  const txPoolerUrl = 'postgresql://user:pass@pooler.example.com:6543/work';

  it('migrates production when DEPLOY_MIGRATIONS_TARGET or VERCEL_ENV is production', () => {
    expect(
      deployDecision({
        DEPLOY_MIGRATIONS_TARGET: 'production',
        DATABASE_MIGRATION_URL: directUrl,
      })
    ).toEqual({ run: true, connectionString: directUrl });

    expect(
      deployDecision({
        VERCEL_ENV: 'production',
        DATABASE_MIGRATION_URL: directUrl,
      })
    ).toEqual({ run: true, connectionString: directUrl });
  });

  it('rejects production without DATABASE_MIGRATION_URL or with port 6543', () => {
    expect(() =>
      deployDecision({ DEPLOY_MIGRATIONS_TARGET: 'production', DATABASE_URL: directUrl })
    ).toThrow(/DATABASE_MIGRATION_URL/);
    expect(() =>
      deployDecision({
        DEPLOY_MIGRATIONS_TARGET: 'production',
        NEXT_PUBLIC_DATABASE_URL: directUrl,
      })
    ).toThrow(/DATABASE_MIGRATION_URL/);
    expect(() =>
      deployDecision({
        DEPLOY_MIGRATIONS_TARGET: 'production',
        DATABASE_MIGRATION_URL: txPoolerUrl,
      })
    ).toThrow(/6543/);
  });

  it('leaves previews alone unless DEPLOY_MIGRATIONS_PREVIEW=1 is set', () => {
    expect(
      deployDecision({ VERCEL_ENV: 'preview', DATABASE_MIGRATION_URL: directUrl })
    ).toMatchObject({ run: false });
    expect(
      deployDecision({
        VERCEL_ENV: 'preview',
        DATABASE_URL: directUrl,
        DEPLOY_MIGRATIONS_PREVIEW: '1',
      })
    ).toEqual({ run: true, connectionString: directUrl });
    expect(() =>
      deployDecision({
        VERCEL_ENV: 'preview',
        DATABASE_URL: txPoolerUrl,
        DEPLOY_MIGRATIONS_PREVIEW: '1',
      })
    ).toThrow(/6543/);
  });

  it('skips when no target is set, in development, or for unknown targets', () => {
    expect(deployDecision({ DATABASE_MIGRATION_URL: directUrl })).toMatchObject({ run: false });
    expect(
      deployDecision({ VERCEL_ENV: 'development', DATABASE_MIGRATION_URL: directUrl })
    ).toMatchObject({ run: false });
    expect(
      deployDecision({ DEPLOY_MIGRATIONS_TARGET: 'staging', DATABASE_MIGRATION_URL: directUrl })
    ).toMatchObject({ run: false });
  });

  it('refuses SKIP_DEPLOY_MIGRATIONS instead of silently skipping', () => {
    expect(() =>
      deployDecision({
        DEPLOY_MIGRATIONS_TARGET: 'production',
        DATABASE_MIGRATION_URL: directUrl,
        SKIP_DEPLOY_MIGRATIONS: '1',
      })
    ).toThrow(/SKIP_DEPLOY_MIGRATIONS/);
  });
});

describe('acquireAdvisoryLock & withAdvisoryLock (fake clock)', () => {
  function fakeClock() {
    let time = 0;
    const sleeps: number[] = [];
    return {
      now: () => time,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        time += ms;
      },
      sleeps,
      elapsed: () => time,
    };
  }

  it('acquires immediately without sleeping when lock is free', async () => {
    const clock = fakeClock();
    const query = vi.fn().mockResolvedValue({ rows: [{ acquired: true }] });
    const client = { query } as unknown as Queryable;

    await acquireAdvisoryLock(client, LOCK_KEY, {
      lockDeadlineMs: 5_000,
      retryIntervalMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith('select pg_try_advisory_lock($1) as acquired', [LOCK_KEY]);
    expect(clock.sleeps).toEqual([]);
  });

  it('retries until the lock becomes available before the deadline', async () => {
    const clock = fakeClock();
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ acquired: false }] })
      .mockResolvedValueOnce({ rows: [{ acquired: false }] })
      .mockResolvedValueOnce({ rows: [{ acquired: true }] });
    const client = { query } as unknown as Queryable;

    await acquireAdvisoryLock(client, LOCK_KEY, {
      lockDeadlineMs: 5_000,
      retryIntervalMs: 250,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(query).toHaveBeenCalledTimes(3);
    expect(clock.sleeps).toEqual([250, 250]);
    expect(clock.elapsed()).toBe(500);
  });

  it('clamps the last sleep to the deadline and throws a clear MigrationError on timeout', async () => {
    const clock = fakeClock();
    const query = vi.fn().mockResolvedValue({ rows: [{ acquired: false }] });
    const client = { query } as unknown as Queryable;

    await expect(
      acquireAdvisoryLock(client, LOCK_KEY, {
        lockDeadlineMs: 1_000,
        retryIntervalMs: 400,
        now: clock.now,
        sleep: clock.sleep,
      })
    ).rejects.toThrow(/Timed out after 1000ms/);

    expect(clock.sleeps).toEqual([400, 400, 200]);
    expect(clock.elapsed()).toBe(1_000);
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('sets session timeouts, runs work, resets timeouts, and unlocks', async () => {
    const clock = fakeClock();
    const calls: { sql: string; params?: unknown[] }[] = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      return { rows: [] };
    });
    const client = { query } as unknown as Queryable;

    const result = await withAdvisoryLock(
      client,
      async () => 'done',
      {
        lockDeadlineMs: 1_000,
        retryIntervalMs: 100,
        lockTimeout: '15s',
        statementTimeout: '2min',
        now: clock.now,
        sleep: clock.sleep,
      },
      LOCK_KEY
    );

    expect(result).toBe('done');
    expect(calls).toEqual([
      { sql: 'select pg_try_advisory_lock($1) as acquired', params: [LOCK_KEY] },
      { sql: "select set_config('lock_timeout', $1, false)", params: ['15s'] },
      { sql: "select set_config('statement_timeout', $1, false)", params: ['2min'] },
      { sql: 'reset lock_timeout', params: undefined },
      { sql: 'reset statement_timeout', params: undefined },
      { sql: 'select pg_advisory_unlock($1)', params: [LOCK_KEY] },
    ]);
  });

  it('does not call pg_advisory_unlock if acquiring the lock timed out', async () => {
    const clock = fakeClock();
    const query = vi.fn().mockResolvedValue({ rows: [{ acquired: false }] });
    const client = { query } as unknown as Queryable;

    await expect(
      withAdvisoryLock(
        client,
        async () => 'never',
        {
          lockDeadlineMs: 200,
          retryIntervalMs: 100,
          now: clock.now,
          sleep: clock.sleep,
        },
        LOCK_KEY
      )
    ).rejects.toThrow(/Timed out after 200ms/);

    const unlockCalls = query.mock.calls.filter(([sql]) => String(sql).includes('unlock'));
    expect(unlockCalls).toEqual([]);
  });

  it('unlocks and preserves the original error when the locked body throws', async () => {
    const clock = fakeClock();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      return { rows: [] };
    });
    const client = { query } as unknown as Queryable;

    await expect(
      withAdvisoryLock(
        client,
        async () => {
          throw new MigrationError('migration exploded');
        },
        { now: clock.now, sleep: clock.sleep },
        LOCK_KEY
      )
    ).rejects.toThrow('migration exploded');

    expect(query).toHaveBeenCalledWith('select pg_advisory_unlock($1)', [LOCK_KEY]);
  });
});
