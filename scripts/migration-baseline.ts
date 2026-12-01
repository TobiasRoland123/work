/**
 * One-time: record which migrations an unjournaled database already has, so deploys apply
 * only the ones after it. Prints the target and changes nothing without --apply.
 *
 *   pnpm db:baseline --through 0049_status_supersessions           # dry run
 *   pnpm db:baseline --through 0049_status_supersessions --apply
 *
 * In production (NODE_ENV=production), requires DATABASE_MIGRATION_URL (direct or session-pooler,
 * never port 6543). Outside production, uses DATABASE_MIGRATION_URL, DATABASE_URL, or PG* settings.
 */
import { openMigrationConnection } from '../lib/db-migrations/connect';
import { MigrationError, readMigrations, recordBaseline } from '../lib/db-migrations/runner';

async function main() {
  const args = process.argv.slice(2);
  const through = args[args.indexOf('--through') + 1];
  if (!args.includes('--through') || !through || through.startsWith('--'))
    throw new MigrationError(
      'Pass --through <migration tag>, for example 0049_status_supersessions.'
    );
  const migrations = readMigrations('./db');
  const index = migrations.findIndex((migration) => migration.tag === through);
  if (index === -1) throw new MigrationError(`No migration named ${through} in db/.`);

  const connection = await openMigrationConnection();
  try {
    const { rows } = await connection.client.query(
      'select current_database() as database, current_user as "user", inet_server_addr() as host'
    );
    console.info('Target:', rows[0]);
    console.info(
      `Marks ${index + 1} migrations as applied (${migrations[0].tag} … ${through}); ` +
        `${migrations.length - index - 1} would then run on the next deploy.`
    );
    if (!args.includes('--apply')) {
      console.info('Dry run. Add --apply to record the baseline.');
      return;
    }
    await recordBaseline(connection.client, migrations, through);
    console.info('Baseline recorded.');
  } finally {
    await connection.close();
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
