/**
 * Apply pending migrations to the configured database. Refuses to run without a migration
 * ledger instead of replaying the whole history, and requires `DATABASE_MIGRATION_URL` in
 * production (never port 6543). See docs/database-migrations.md.
 */
import { openMigrationConnection } from '../lib/db-migrations/connect';
import {
  applyPendingMigrations,
  MigrationError,
  readMigrations,
} from '../lib/db-migrations/runner';

async function main() {
  const connection = await openMigrationConnection();
  try {
    const applied = await applyPendingMigrations(connection.client, readMigrations('./db'));
    if (applied.length) console.info(`Database migrations: applied ${applied.join(', ')}.`);
  } finally {
    await connection.close();
  }
}

main().catch((error) => {
  console.error(
    error instanceof MigrationError ? error.message : `Database migration failed: ${error.message}`
  );
  process.exitCode = 1;
});
