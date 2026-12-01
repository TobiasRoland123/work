/**
 * Verifies the repository's SQL migrations against an empty PostgreSQL database and `db/schema.ts`:
 *  1. Ensures there are no orphan `.sql` files outside `db/meta/_journal.json` and timestamps are strictly increasing.
 *  2. Runs `drizzle-kit check` to validate journal & snapshot consistency.
 *  3. Runs `drizzle-kit generate` into a temporary copy of `db/` and fails if `db/schema.ts` has ungenerated changes.
 *  4. Bootstraps an empty database with the pre-Slack `0033` snapshot, records the baseline, and applies every
 *     subsequent migration through the real runner (`applyPendingMigrations`), then verifies idempotency and checksums.
 *  5. Pushes `db/schema.ts` to a sibling database on the same server and asserts schema parity (tables, RLS, columns,
 *     enums, indexes).
 *
 * Expects `DATABASE_MIGRATION_URL` (or `DATABASE_URL` outside production) pointing at an empty disposable database.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import {
  applyPendingMigrations,
  assertSafeMigrationUrl,
  findOrphanMigrationFiles,
  MigrationError,
  readMigrations,
  recordBaseline,
} from '../lib/db-migrations/runner';

const BASELINE_TAG = '0033_cool_hemingway';
const BASELINE_SNAPSHOT = 'db/meta/0033_snapshot.json';

function resolveVerifyUrl(): string {
  const raw = process.env.DATABASE_MIGRATION_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!raw) {
    throw new MigrationError(
      'Set DATABASE_MIGRATION_URL (or DATABASE_URL) to an empty disposable PostgreSQL database.'
    );
  }
  return assertSafeMigrationUrl(raw);
}

function checkNoOrphansAndValidJournal() {
  const orphans = findOrphanMigrationFiles('./db');
  if (orphans.length) {
    throw new MigrationError(
      `Orphan migration SQL files found outside db/meta/_journal.json: ${orphans.join(', ')}.`
    );
  }
  const migrations = readMigrations('./db');
  console.info(`Journal check passed (${migrations.length} migrations, 0 orphans).`);
  return migrations;
}

function runDrizzleKitCheck() {
  execFileSync('pnpm', ['exec', 'drizzle-kit', 'check'], { stdio: 'inherit' });
}

function checkNoPendingDrizzleGenerate() {
  const cacheRoot = path.resolve('.cache');
  mkdirSync(cacheRoot, { recursive: true });
  const tempDir = mkdtempSync(path.join(cacheRoot, 'drizzle-drift-'));
  try {
    cpSync(path.resolve('db'), tempDir, { recursive: true });
    const before = new Set(readdirSync(tempDir).filter((file) => file.endsWith('.sql')));
    const relativeOut = `./${path.relative(process.cwd(), tempDir)}`;
    execFileSync(
      'pnpm',
      [
        'exec',
        'drizzle-kit',
        'generate',
        '--schema',
        './db/schema.ts',
        '--out',
        relativeOut,
        '--dialect',
        'postgresql',
      ],
      { stdio: 'inherit' }
    );
    const created = readdirSync(tempDir)
      .filter((file) => file.endsWith('.sql') && !before.has(file))
      .sort();
    if (created.length) {
      const preview = created
        .map((file) => `--- ${file} ---\n${readFileSync(path.join(tempDir, file), 'utf8')}`)
        .join('\n');
      throw new MigrationError(
        `db/schema.ts has changes not captured by a migration (${created.join(', ')}). ` +
          `Run \`pnpm db:generate\` and commit the migration.\n${preview}`
      );
    }
    console.info('Drizzle schema drift check passed (no pending migration generated).');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function introspectPublicSchema(connectionString: string) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const tables = await client.query<{ table_name: string; rls: boolean }>(`
      SELECT c.relname AS table_name, c.relrowsecurity AS rls
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY 1
    `);
    const columns = await client.query<{
      table_name: string;
      column_name: string;
      udt_name: string;
      character_maximum_length: number | null;
      numeric_precision: number | null;
      numeric_scale: number | null;
      is_nullable: string;
    }>(`
      SELECT table_name, column_name, udt_name, character_maximum_length,
             numeric_precision, numeric_scale, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, column_name
    `);
    const enums = await client.query<{ name: string; values: string[] }>(`
      SELECT t.typname AS name, array_agg(e.enumlabel ORDER BY e.enumsortorder) AS values
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public'
      GROUP BY t.typname
      ORDER BY 1
    `);
    const indexes = await client.query<{ tablename: string; indexname: string }>(`
      SELECT tablename, indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname NOT IN (
          SELECT conname FROM pg_constraint WHERE connamespace = 'public'::regnamespace
        )
      ORDER BY 1, 2
    `);
    return {
      tables: tables.rows,
      columns: columns.rows,
      enums: enums.rows,
      indexes: indexes.rows,
    };
  } finally {
    await client.end();
  }
}

function diffEntries<T>(label: string, migrated: T[], pushed: T[]): string | null {
  const a = JSON.stringify(migrated, null, 2);
  const b = JSON.stringify(pushed, null, 2);
  if (a === b) return null;
  return `${label} mismatch between migrated database and db/schema.ts:\nMigrated:\n${a}\nExpected (db/schema.ts):\n${b}`;
}

async function applyMigrationsAndCheckSchemaParity(connectionString: string) {
  const migrations = readMigrations('./db');
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const existing = await client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM information_schema.tables WHERE table_schema = 'public'"
    );
    if (Number(existing.rows[0].count) > 0) {
      throw new MigrationError(
        'Target database is not empty. Run migration verification against an empty disposable database.'
      );
    }

    const roleExists = await client.query<{ present: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') AS present"
    );
    if (!roleExists.rows[0]?.present) {
      await client.query('CREATE ROLE service_role NOLOGIN');
    }

    // Reconstruct the pre-Slack schema captured by 0033_snapshot.json (0000 is an introspection
    // stub and 0001..0033 predate automated replay), then run 0034..HEAD via the real runner.
    const emptySnapshot = await generateDrizzleJson({});
    const baselineSnapshot = JSON.parse(readFileSync(BASELINE_SNAPSHOT, 'utf8'));
    const baselineStatements = await generateMigration(emptySnapshot, baselineSnapshot);
    for (const statement of baselineStatements) {
      if (statement.trim()) await client.query(statement);
    }

    await recordBaseline(client, migrations, BASELINE_TAG);
    const applied = await applyPendingMigrations(client, migrations);
    console.info(
      `Applied ${applied.length} migrations from ${BASELINE_TAG} through ${applied.at(-1) ?? BASELINE_TAG}.`
    );

    const secondPass = await applyPendingMigrations(client, migrations);
    if (secondPass.length !== 0) {
      throw new MigrationError(
        `Expected second migration pass to be a no-op, but applied: ${secondPass.join(', ')}.`
      );
    }
    console.info('Idempotency & checksum verification pass succeeded.');

    // Create a sibling database, push db/schema.ts into it, and verify structural parity.
    const parsed = new URL(connectionString);
    const baseDb = parsed.pathname.replace(/^\//, '');
    const schemaDb = `${baseDb}_schema_check`;
    await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(schemaDb)}`);
    await client.query(`CREATE DATABASE ${client.escapeIdentifier(schemaDb)}`);

    try {
      const schemaUrl = new URL(connectionString);
      schemaUrl.pathname = `/${schemaDb}`;
      const pushEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'test',
        PGHOST: schemaUrl.hostname,
        PGPORT: schemaUrl.port || '5432',
        PGUSER: decodeURIComponent(schemaUrl.username),
        PGPASSWORD: decodeURIComponent(schemaUrl.password),
        PGDATABASE: schemaDb,
      };
      execFileSync('pnpm', ['exec', 'drizzle-kit', 'push', '--force'], {
        stdio: 'inherit',
        env: pushEnv,
      });

      const [migratedSchema, pushedSchema] = await Promise.all([
        introspectPublicSchema(connectionString),
        introspectPublicSchema(schemaUrl.toString()),
      ]);

      const diffs = [
        diffEntries('Tables / RLS', migratedSchema.tables, pushedSchema.tables),
        diffEntries('Columns', migratedSchema.columns, pushedSchema.columns),
        diffEntries('Enums', migratedSchema.enums, pushedSchema.enums),
        diffEntries('Indexes', migratedSchema.indexes, pushedSchema.indexes),
      ].filter((diff): diff is string => diff !== null);

      if (diffs.length) {
        throw new MigrationError(diffs.join('\n\n'));
      }
      console.info('Schema parity check passed (migrations reproduce db/schema.ts).');
    } finally {
      await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(schemaDb)}`);
    }
  } finally {
    await client.end();
  }
}

async function main() {
  checkNoOrphansAndValidJournal();
  runDrizzleKitCheck();
  checkNoPendingDrizzleGenerate();
  const url = resolveVerifyUrl();
  await applyMigrationsAndCheckSchemaParity(url);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
