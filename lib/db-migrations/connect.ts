import { Client, type ClientBase } from 'pg';
import {
  assertSafeMigrationUrl,
  MigrationError,
  resolveMigrationConnectionString,
  TRANSACTION_POOLER_PORT,
} from './runner';

export type MigrationConnection = {
  client: ClientBase;
  close: () => Promise<void>;
};

/**
 * Opens a direct/session-pooler PostgreSQL connection for operator migration scripts
 * (`pnpm db:migrate`, `pnpm db:baseline`).
 *
 * - In production (`NODE_ENV=production`), `DATABASE_MIGRATION_URL` is required (no fallback to
 *   `DATABASE_URL` or `NEXT_PUBLIC_DATABASE_URL`).
 * - Outside production, uses `DATABASE_MIGRATION_URL`, then `DATABASE_URL`, or falls back to
 *   the local `PG*` configuration loaded by `db/index.ts`.
 * - Rejects port 6543 (transaction pooler) in all environments.
 */
export async function openMigrationConnection(
  env: Record<string, string | undefined> = process.env
): Promise<MigrationConnection> {
  if (env.NODE_ENV === 'production') {
    const connectionString = resolveMigrationConnectionString(env, 'production');
    const client = new Client({ connectionString });
    await client.connect();
    return { client, close: () => client.end() };
  }

  const explicitUrl = env.DATABASE_MIGRATION_URL?.trim() || env.DATABASE_URL?.trim();
  if (explicitUrl) {
    const connectionString = assertSafeMigrationUrl(explicitUrl);
    const client = new Client({ connectionString });
    await client.connect();
    return { client, close: () => client.end() };
  }

  const { pool } = await import('../../db');
  if (Number(pool.options.port) === TRANSACTION_POOLER_PORT) {
    await pool.end();
    throw new MigrationError(
      `Refusing to run migrations against port ${TRANSACTION_POOLER_PORT} (transaction pooler). ` +
        'Use a direct (port 5432) or session-pooler connection.'
    );
  }
  const client = await pool.connect();
  return {
    client,
    close: async () => {
      client.release();
      await pool.end();
    },
  };
}
