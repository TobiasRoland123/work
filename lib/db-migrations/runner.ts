import { readMigrationFiles } from 'drizzle-orm/migrator';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ClientBase } from 'pg';

/**
 * Applies the repository's SQL migrations to a database that records them in Drizzle's
 * ledger (`drizzle.__drizzle_migrations`). Unlike `migrate()` from drizzle-orm, an empty or
 * missing ledger is an error rather than a reason to replay the whole history: the earliest
 * migrations are an introspection baseline and production was migrated by hand before the
 * ledger existed. A person records the baseline once with `pnpm db:baseline`.
 */

export type MigrationFile = {
  tag: string;
  /** The journal's `when`; Drizzle stores it as the ledger's `created_at`. */
  when: number;
  hash: string;
  statements: string[];
};

export type Ledger = { schema: string; table: string };
export const drizzleLedger: Ledger = { schema: 'drizzle', table: '__drizzle_migrations' };

/** A migration problem a person must resolve; the message says what to do. */
export class MigrationError extends Error {}

// Arbitrary constant shared by every deploy, so concurrent migration runs apply in turn.
export const LOCK_KEY = 7_204_519_331;
export const TRANSACTION_POOLER_PORT = 6543;
export const DEFAULT_LOCK_DEADLINE_MS = 120_000;
export const DEFAULT_LOCK_RETRY_INTERVAL_MS = 500;
export const DEFAULT_LOCK_TIMEOUT = '10s';
export const DEFAULT_STATEMENT_TIMEOUT = '5min';

export type MigrationTarget = 'production' | 'preview' | 'development';

export type Queryable = Pick<ClientBase, 'query'>;

export type LockOptions = {
  /** Maximum time to wait for the advisory lock before failing. Default: 120_000 ms (2 min). */
  lockDeadlineMs?: number;
  /** Interval between `pg_try_advisory_lock` attempts. Default: 500 ms. */
  retryIntervalMs?: number;
  /** Injectable clock for deterministic tests. Default: `Date.now`. */
  now?: () => number;
  /** Injectable sleep for deterministic tests. Default: `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** PostgreSQL `lock_timeout` applied to the migration session. Default: `'10s'`. */
  lockTimeout?: string;
  /** PostgreSQL `statement_timeout` applied to the migration session. Default: `'5min'`. */
  statementTimeout?: string;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Rejects connection strings that route through Supabase's transaction pooler (port 6543 or
 * `pgbouncer=true`). Session-level advisory locks and session timeouts are unsafe when
 * statements can be multiplexed across different backend connections.
 */
export function assertSafeMigrationUrl(connectionString: string): string {
  const trimmed = connectionString.trim();
  if (!trimmed) {
    throw new MigrationError('Migration connection string is empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MigrationError(
      'Migration connection string is not a valid PostgreSQL URL. Set DATABASE_MIGRATION_URL to a direct or session-pooler URL.'
    );
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new MigrationError(
      `Migration connection string must use postgres:// or postgresql:// (got "${parsed.protocol}").`
    );
  }

  const port = parsed.port ? Number(parsed.port) : 5432;
  if (port === TRANSACTION_POOLER_PORT) {
    throw new MigrationError(
      `Refusing to run migrations against port ${TRANSACTION_POOLER_PORT} (transaction pooler). ` +
        'Session-level advisory locks and session settings are unsafe through a transaction pooler. ' +
        'Set DATABASE_MIGRATION_URL to a direct (port 5432) or session-pooler connection string.'
    );
  }

  if (parsed.searchParams.get('pgbouncer')?.toLowerCase() === 'true') {
    throw new MigrationError(
      'Refusing to run migrations against a pgbouncer=true connection string (transaction pooler). ' +
        'Set DATABASE_MIGRATION_URL to a direct or session-pooler connection string.'
    );
  }

  return trimmed;
}

/**
 * Resolves the database URL for running migrations. Production requires `DATABASE_MIGRATION_URL`
 * with no fallback; non-production targets may fall back to `DATABASE_URL`. The legacy
 * `NEXT_PUBLIC_DATABASE_URL` variable is never read.
 */
export function resolveMigrationConnectionString(
  env: Record<string, string | undefined>,
  target: MigrationTarget
): string {
  const migrationUrl = env.DATABASE_MIGRATION_URL?.trim();
  if (migrationUrl) return assertSafeMigrationUrl(migrationUrl);

  if (target === 'production') {
    throw new MigrationError(
      'DATABASE_MIGRATION_URL is not set for production migrations. ' +
        'Production migrations do not fall back to DATABASE_URL (which may use the transaction pooler). ' +
        'Set DATABASE_MIGRATION_URL to a direct or session-pooler PostgreSQL connection string.'
    );
  }

  const appUrl = env.DATABASE_URL?.trim();
  if (appUrl) return assertSafeMigrationUrl(appUrl);

  throw new MigrationError(
    `DATABASE_MIGRATION_URL (or DATABASE_URL outside production) is not set for the ${target} environment.`
  );
}

export function readMigrations(folder: string): MigrationFile[] {
  const journal = JSON.parse(readFileSync(path.join(folder, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string; when: number }[];
  };
  const files = readMigrationFiles({ migrationsFolder: folder });
  const migrations = journal.entries.map((entry, index) => ({
    tag: entry.tag,
    when: entry.when,
    hash: files[index].hash,
    statements: files[index].sql.filter((statement) => statement.trim()),
  }));
  // Pending migrations are found by timestamp, exactly as Drizzle does, so order must agree.
  migrations.forEach((migration, index) => {
    if (index && migration.when <= migrations[index - 1].when)
      throw new MigrationError(
        `${migration.tag} is not newer than ${migrations[index - 1].tag} in db/meta/_journal.json.`
      );
  });
  return migrations;
}

/** Returns `.sql` files in `folder` that are not listed in `meta/_journal.json`. */
export function findOrphanMigrationFiles(folder: string): string[] {
  const journal = JSON.parse(readFileSync(path.join(folder, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const journalFiles = new Set(journal.entries.map((entry) => `${entry.tag}.sql`));
  return readdirSync(folder)
    .filter((file) => file.endsWith('.sql') && !journalFiles.has(file))
    .sort();
}

export type LedgerEntry = { hash: string; createdAt: number };

/**
 * Verifies every recorded ledger entry against the migration files in `db/` (including SHA-256
 * checksums) and returns the migrations newer than the ledger's latest entry.
 */
export function pendingMigrations(
  migrations: readonly MigrationFile[],
  applied: readonly LedgerEntry[]
): MigrationFile[] {
  if (!applied.length)
    throw new MigrationError(
      'The database has no migration ledger, so it is unknown which migrations it already ' +
        'has. Record its baseline once with `pnpm db:baseline` (docs/database-migrations.md). ' +
        'Nothing was applied.'
    );

  const byWhen = new Map<number, MigrationFile>(
    migrations.map((migration) => [migration.when, migration])
  );

  let latestCreatedAt = -Infinity;
  for (const entry of applied) {
    const migration = byWhen.get(entry.createdAt);
    if (!migration) {
      throw new MigrationError(
        `The ledger entry (${entry.createdAt}) matches no migration in db/. ` +
          'The database may be ahead of this branch or an applied migration was removed. ' +
          'Nothing was applied.'
      );
    }
    if (migration.hash !== entry.hash) {
      throw new MigrationError(
        `Checksum mismatch for already-applied migration ${migration.tag}: ` +
          `ledger has ${entry.hash}, db/${migration.tag}.sql has ${migration.hash}. ` +
          'Never edit an already-applied migration; create a new migration instead. ' +
          'Nothing was applied.'
      );
    }
    if (entry.createdAt > latestCreatedAt) latestCreatedAt = entry.createdAt;
  }

  return migrations.filter((migration) => migration.when > latestCreatedAt);
}

const ledgerName = (client: ClientBase, ledger: Ledger) =>
  `${client.escapeIdentifier(ledger.schema)}.${client.escapeIdentifier(ledger.table)}`;

async function readLedgerEntries(client: ClientBase, ledger: Ledger): Promise<LedgerEntry[]> {
  const { rows } = await client.query<{ exists: boolean }>(
    'select to_regclass($1) is not null as exists',
    [ledgerName(client, ledger)]
  );
  if (!rows[0].exists) return [];
  const entries = await client.query<{ hash: string; created_at: string }>(
    `select hash, created_at from ${ledgerName(client, ledger)} order by created_at asc, id asc`
  );
  return entries.rows.map((row) => ({ hash: row.hash, createdAt: Number(row.created_at) }));
}

/**
 * Acquires a PostgreSQL session advisory lock using `pg_try_advisory_lock` in a retry loop
 * bounded by `lockDeadlineMs`. Throws a `MigrationError` if the lock cannot be acquired before
 * the deadline passes.
 */
export async function acquireAdvisoryLock(
  client: Queryable,
  lockKey: number = LOCK_KEY,
  {
    lockDeadlineMs = DEFAULT_LOCK_DEADLINE_MS,
    retryIntervalMs = DEFAULT_LOCK_RETRY_INTERVAL_MS,
    now = Date.now,
    sleep = defaultSleep,
  }: Pick<LockOptions, 'lockDeadlineMs' | 'retryIntervalMs' | 'now' | 'sleep'> = {}
): Promise<void> {
  if (!Number.isFinite(lockDeadlineMs) || lockDeadlineMs < 0) {
    throw new MigrationError(`Invalid migration lock deadline: ${lockDeadlineMs}.`);
  }
  if (!Number.isFinite(retryIntervalMs) || retryIntervalMs <= 0) {
    throw new MigrationError(`Invalid migration lock retry interval: ${retryIntervalMs}.`);
  }

  const startedAt = now();
  const deadline = startedAt + lockDeadlineMs;

  for (;;) {
    const { rows } = await client.query<{ acquired: boolean }>(
      'select pg_try_advisory_lock($1) as acquired',
      [lockKey]
    );
    if (rows[0]?.acquired === true) return;

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new MigrationError(
        `Timed out after ${lockDeadlineMs}ms waiting for migration advisory lock (${lockKey}). ` +
          'Another migration may be running or a stuck session may be holding the lock.'
      );
    }

    await sleep(Math.min(retryIntervalMs, remaining));
  }
}

/**
 * Runs `fn` while holding the migration advisory lock with session-level `lock_timeout` and
 * `statement_timeout` configured. Always releases the lock and resets session timeouts when
 * the lock was acquired.
 */
export async function withAdvisoryLock<T>(
  client: Queryable,
  fn: () => Promise<T>,
  {
    lockDeadlineMs = DEFAULT_LOCK_DEADLINE_MS,
    retryIntervalMs = DEFAULT_LOCK_RETRY_INTERVAL_MS,
    now = Date.now,
    sleep = defaultSleep,
    lockTimeout = DEFAULT_LOCK_TIMEOUT,
    statementTimeout = DEFAULT_STATEMENT_TIMEOUT,
  }: LockOptions = {},
  lockKey: number = LOCK_KEY
): Promise<T> {
  await acquireAdvisoryLock(client, lockKey, { lockDeadlineMs, retryIntervalMs, now, sleep });
  let bodyError: unknown;
  let hasBodyError = false;
  try {
    await client.query("select set_config('lock_timeout', $1, false)", [lockTimeout]);
    await client.query("select set_config('statement_timeout', $1, false)", [statementTimeout]);
    return await fn();
  } catch (error) {
    bodyError = error;
    hasBodyError = true;
    throw error;
  } finally {
    try {
      await client.query('reset lock_timeout');
      await client.query('reset statement_timeout');
      await client.query('select pg_advisory_unlock($1)', [lockKey]);
    } catch (cleanupError) {
      if (!hasBodyError) throw cleanupError;
      void bodyError;
    }
  }
}

type Log = (message: string) => void;

export type ApplyMigrationsOptions = LockOptions & {
  ledger?: Ledger;
  log?: Log;
};

/**
 * Apply every pending migration, each in its own transaction together with its ledger
 * entry, so a failure leaves the database at the last completed migration.
 */
export async function applyPendingMigrations(
  client: ClientBase,
  migrations: readonly MigrationFile[],
  {
    ledger = drizzleLedger,
    log = console.info,
    lockTimeout = DEFAULT_LOCK_TIMEOUT,
    statementTimeout = DEFAULT_STATEMENT_TIMEOUT,
    ...lockOptions
  }: ApplyMigrationsOptions = {}
): Promise<string[]> {
  return withAdvisoryLock(
    client,
    async () => {
      const applied = await readLedgerEntries(client, ledger);
      const pending = pendingMigrations(migrations, applied);
      if (!pending.length) log('Database migrations: up to date.');
      for (const migration of pending) {
        log(`Database migrations: applying ${migration.tag}`);
        await client.query('begin');
        try {
          await client.query("select set_config('lock_timeout', $1, true)", [lockTimeout]);
          await client.query("select set_config('statement_timeout', $1, true)", [
            statementTimeout,
          ]);
          for (const statement of migration.statements) await client.query(statement);
          await client.query(
            `insert into ${ledgerName(client, ledger)} (hash, created_at) values ($1, $2)`,
            [migration.hash, migration.when]
          );
          await client.query('commit');
        } catch (error) {
          await client.query('rollback');
          throw new MigrationError(
            `${migration.tag} failed and was rolled back: ${(error as Error).message}`
          );
        }
      }
      return pending.map((migration) => migration.tag);
    },
    { ...lockOptions, lockTimeout, statementTimeout }
  );
}

export type RecordBaselineOptions = LockOptions & {
  ledger?: Ledger;
};

/**
 * Record that the database already has every migration up to and including `throughTag`.
 * Only for a ledger that is missing or empty; it runs no migration SQL.
 */
export async function recordBaseline(
  client: ClientBase,
  migrations: readonly MigrationFile[],
  throughTag: string,
  { ledger = drizzleLedger, ...lockOptions }: RecordBaselineOptions = {}
): Promise<string[]> {
  const through = migrations.findIndex((migration) => migration.tag === throughTag);
  if (through === -1) throw new MigrationError(`No migration named ${throughTag} in db/.`);
  const applied = migrations.slice(0, through + 1);
  return withAdvisoryLock(
    client,
    async () => {
      await client.query('begin');
      try {
        await client.query(
          `create schema if not exists ${client.escapeIdentifier(ledger.schema)}`
        );
        // The same definition drizzle-orm creates, so `migrate()` and drizzle-kit agree with it.
        await client.query(
          `create table if not exists ${ledgerName(client, ledger)} ` +
            '(id serial primary key, hash text not null, created_at bigint)'
        );
        const { rows } = await client.query(`select 1 from ${ledgerName(client, ledger)} limit 1`);
        if (rows.length)
          throw new MigrationError('The migration ledger already has entries; no baseline needed.');
        for (const migration of applied)
          await client.query(
            `insert into ${ledgerName(client, ledger)} (hash, created_at) values ($1, $2)`,
            [migration.hash, migration.when]
          );
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw error;
      }
      return applied.map((migration) => migration.tag);
    },
    lockOptions
  );
}

export type DeployDecision =
  | { run: true; connectionString: string }
  | { run: false; reason: string };

/**
 * Decides whether `pnpm db:deploy-migrate` should migrate its target database, from either
 * `DEPLOY_MIGRATIONS_TARGET` (used in GitHub Actions) or `VERCEL_ENV`.
 */
export function deployDecision(env: Record<string, string | undefined>): DeployDecision {
  const skip = env.SKIP_DEPLOY_MIGRATIONS?.trim().toLowerCase();
  if (skip && skip !== '0' && skip !== 'false') {
    throw new MigrationError(
      'SKIP_DEPLOY_MIGRATIONS is no longer supported. Migrations run outside Vercel builds ' +
        'in the production deploy workflow rather than being skipped silently.'
    );
  }

  const target = env.DEPLOY_MIGRATIONS_TARGET?.trim() || env.VERCEL_ENV?.trim();
  if (!target) {
    return { run: false, reason: 'neither DEPLOY_MIGRATIONS_TARGET nor VERCEL_ENV is set.' };
  }
  if (target === 'development') return { run: false, reason: 'development environment.' };
  // A preview builds unmerged code; it must not migrate a database production also uses.
  if (target === 'preview' && env.DEPLOY_MIGRATIONS_PREVIEW !== '1') {
    return {
      run: false,
      reason:
        'preview environments migrate only with DEPLOY_MIGRATIONS_PREVIEW=1, set when previews ' +
        'have their own database.',
    };
  }
  if (target !== 'preview' && target !== 'production') {
    return { run: false, reason: `unknown migration target "${target}".` };
  }

  const connectionString = resolveMigrationConnectionString(env, target);
  return { run: true, connectionString };
}
