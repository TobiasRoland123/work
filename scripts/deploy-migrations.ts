/**
 * Applies pending migrations to a deployment database (run from the GitHub Actions production
 * deploy workflow after `pnpm build` succeeds, or explicitly in preview environments with their
 * own database). Uses `DATABASE_MIGRATION_URL` (never port 6543) with a bounded advisory lock
 * and full ledger checksum verification.
 */
import { Client } from 'pg';
import {
  applyPendingMigrations,
  DEFAULT_LOCK_DEADLINE_MS,
  deployDecision,
  MigrationError,
  readMigrations,
} from '../lib/db-migrations/runner';

function parseLockDeadlineMs(raw: string | undefined): number {
  if (!raw?.trim()) return DEFAULT_LOCK_DEADLINE_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new MigrationError(
      `MIGRATION_LOCK_DEADLINE_MS must be a non-negative integer (got "${raw}").`
    );
  }
  return parsed;
}

async function main() {
  const decision = deployDecision(process.env);
  if (!decision.run) {
    console.info(`Database migrations: skipped, ${decision.reason}`);
    return;
  }
  const lockDeadlineMs = parseLockDeadlineMs(process.env.MIGRATION_LOCK_DEADLINE_MS);
  const migrations = readMigrations('./db');
  const client = new Client({ connectionString: decision.connectionString });
  await client.connect();
  try {
    const applied = await applyPendingMigrations(client, migrations, { lockDeadlineMs });
    if (applied.length) console.info(`Database migrations: applied ${applied.join(', ')}.`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(
    error instanceof MigrationError
      ? `Database migrations: ${error.message}`
      : `Database migrations failed: ${(error as Error).message}`
  );
  process.exitCode = 1;
});
