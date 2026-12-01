# Database migrations

Vercel builds are build-only (`vercel.json` sets `"buildCommand": "pnpm build"` and `"git": { "deploymentEnabled": { "main": false } }`). Production deployments are orchestrated by [Production Deploy](../.github/workflows/deploy-production.yml) on push to `main` (and `workflow_dispatch`) under a serialized `production-deploy` concurrency group (`cancel-in-progress: false`):

1. **Build (`pnpm build`)** — verifies the Next.js build succeeds before touching the database.
2. **Migrate (`pnpm db:deploy-migrate`)** — applies pending migrations from `db/` that are newer than `drizzle.__drizzle_migrations`, one transaction each together with its ledger entry.
3. **Deploy (Vercel Deploy Hook)** — triggers Vercel to build and promote `main` only after both build and migrations succeed, and only if `origin/main` has not already advanced to a newer queued commit.

If the build fails, migrations never run. If a migration fails, its transaction rolls back, the Deploy Hook is never called, and the previous Vercel deployment keeps serving against the last completed migration. See [ADR 0005](adr/0005-production-migrations-run-outside-vercel-builds.md).

## Connection URL and safety guards

The runner (`lib/db-migrations/runner.ts`) enforces strict connection and locking guarantees:

- **Dedicated migration URL**: Production migrations require `DATABASE_MIGRATION_URL` with **no fallback** to `DATABASE_URL` or `NEXT_PUBLIC_DATABASE_URL`. Outside production (preview/local), the runner prefers `DATABASE_MIGRATION_URL` and falls back to `DATABASE_URL`.
- **No transaction pooler**: The runner refuses any URL on port `6543` (Supabase's transaction pooler) or with `pgbouncer=true`. Point `DATABASE_MIGRATION_URL` at Supabase's direct connection (port `5432`) or session pooler (port `5432`).
- **Bounded advisory lock**: Every migration and baseline run acquires a session advisory lock with `pg_try_advisory_lock` in a retry loop bounded by a 2-minute deadline (configurable via `MIGRATION_LOCK_DEADLINE_MS`), plus session `lock_timeout = '10s'` and `statement_timeout = '5min'`. A stuck lock fails clearly instead of hanging until a job timeout.
- **Checksum verification**: Before applying anything, the runner compares every recorded `hash` in `drizzle.__drizzle_migrations` against the SHA-256 hash of its file in `db/`. If any already-applied migration file was edited or removed, the run fails without applying anything.
- **No silent skip**: `SKIP_DEPLOY_MIGRATIONS` is no longer supported and causes `pnpm db:deploy-migrate` to fail fast instead of silently skipping migrations.

## When migrations run

| Environment                                              | Migrates                                                |
| -------------------------------------------------------- | ------------------------------------------------------- |
| Production (`push` to `main` via `deploy-production.yml`)| Always (after `pnpm build`, before Vercel Deploy Hook)  |
| Preview (`VERCEL_ENV=preview`)                           | Never in default Vercel builds; only when explicitly invoked with `DEPLOY_MIGRATIONS_PREVIEW=1` |
| Local development, PR CI                                 | Never against production (CI tests against disposable Postgres) |

Preview builds run unmerged code and must never migrate production's database. Only set `DEPLOY_MIGRATIONS_PREVIEW=1` in an environment that has its own isolated preview database.

## A database without a ledger

The repository's earliest migrations (`0000`–`0033`) start from an introspection baseline, and production was originally migrated by hand without a Drizzle ledger. Replaying the whole history against it would fail or damage it, so the runner never treats a missing or empty ledger as "nothing applied"—it stops with an error and applies nothing.

Record the baseline once, after confirming which migrations the database already has:

1. Take a backup and verify it, as in the [0049 repair](production-status-supersessions-repair.md#confirm-the-target-and-take-a-backup).
2. Find the latest migration the database fully has. For example, these read-only checks show whether `0049` and `0050` are present:

   ```sql
   select to_regclass('public.status_supersessions') as has_0049,
          to_regclass('public.admin_status_changes') as has_0050;
   ```

   Inspect each newer migration's SQL the same way. Do not assume a migration is present because its code was deployed.

3. Dry run, then record, using the direct/session-pooler `DATABASE_MIGRATION_URL`:

   ```sh
   NODE_ENV=production DATABASE_MIGRATION_URL=… pnpm db:baseline --through 0049_status_supersessions
   NODE_ENV=production DATABASE_MIGRATION_URL=… pnpm db:baseline --through 0049_status_supersessions --apply
   ```

   The dry run prints the target database and how many migrations the next deploy would apply. `--apply` writes ledger entries only; it runs no migration SQL and refuses a ledger that already has entries.

4. Run the production deploy workflow (`main`) to apply every migration after the baseline.

If you choose a baseline that is too early, the deploy re-runs a migration the database already has (which could duplicate data updates). If you choose a baseline that is too late, a migration is skipped and must be applied by hand.

## Writing migrations (expand-then-contract)

Generate migrations with `pnpm db:generate`. **Never edit a migration that has been committed or deployed**: the runner verifies every applied migration's SHA-256 checksum against the ledger, and CI fails if an existing `.sql` file is modified.

Because migrations apply **before** the new code goes live—and Vercel Instant Rollback can revert application code without rolling back the database—every migration must remain backward-compatible with the currently serving deployment. Follow the **expand-then-contract** pattern across two deploys for any destructive or incompatible schema change:

### Safe in a single deploy (expand)
- Creating new tables, indexes, and RLS policies.
- Adding nullable columns (`ADD COLUMN ...`).
- Adding `NOT NULL` columns **with a `DEFAULT`** (`ADD COLUMN ... DEFAULT ... NOT NULL`).
- Relaxing constraints (`DROP NOT NULL`, `DROP DEFAULT`).
- Adding a new PostgreSQL enum value in its **own** migration.

### Enum values rule
Each migration runs in one transaction. A migration that adds a PostgreSQL enum value (`ALTER TYPE ... ADD VALUE ...`) and uses that value in a default, `UPDATE`, or constraint **must be split into two separate migrations**, because PostgreSQL cannot use a newly added enum value within the same transaction that added it.

### Renaming a column or table (two deploys)
1. **Deploy 1 (Expand)**: Add the new column (nullable or with a default) or new table, backfill existing rows, and update application code to dual-write (or read from the new name with fallback to the old name).
2. **Deploy 2 (Contract)**: Once Deploy 1 is live and stable (no rollback needed), switch code to read/write only the new name, then add a follow-up migration that drops the old column or table with `-- migration-lint: allow-breaking <reason>`.

### Dropping a column or table (two deploys)
1. **Deploy 1 (Stop reading/writing)**: Remove all application references to the column or table (including `db/schema.ts` queries) and deploy.
2. **Deploy 2 (Contract)**: Once Deploy 1 is live and stable, drop the column or table in a migration with `-- migration-lint: allow-breaking <reason>`.

### Changing a column type or adding `NOT NULL` without a default (two deploys)
- **Type change**: Add a new column with the target type, backfill and dual-write in Deploy 1, switch reads and drop the old column in Deploy 2 (avoid `ALTER COLUMN ... TYPE`, which rewrites the table under an `ACCESS EXCLUSIVE` lock and breaks the running deployment).
- **`SET NOT NULL`**: Either set a `DEFAULT` (and backfill NULLs) before `SET NOT NULL`, or backfill and ensure Deploy 1 always writes non-null values before adding `SET NOT NULL` in Deploy 2.

## CI migration checks

The `migration-check` job in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every push and pull request with its own PostgreSQL 16 service:

- **`pnpm db:verify-migrations`** (`scripts/verify-migrations.ts`):
  - Fails if any orphan `.sql` file exists outside `db/meta/_journal.json` or timestamps are non-increasing.
  - Runs `drizzle-kit check` and checks `drizzle-kit generate` into a temp directory so `db/schema.ts` cannot drift ahead of migrations.
  - Bootstraps an empty database from `db/meta/0033_snapshot.json`, applies `0034` onward through the real runner (`applyPendingMigrations`), re-runs to confirm idempotency and checksum verification, and verifies structural schema parity (tables, RLS, columns, enums, indexes) against `db/schema.ts`.
- **`pnpm db:lint-migrations`** (`scripts/lint-migrations.ts`):
  - Rejects edits to existing migration `.sql` files in the PR diff.
  - Lints newly added migration `.sql` files and fails on non-backward-compatible statements (`DROP TABLE`, `DROP COLUMN`, `RENAME`, `ALTER ... TYPE`, `SET NOT NULL` / `ADD COLUMN ... NOT NULL` without a `DEFAULT`, dropping enum types/values).
  - For intentional Deploy 2 contract migrations, add a comment at the top of the `.sql` file explaining why it is safe:

    ```sql
    -- migration-lint: allow-breaking contract deploy after 2026-12-01 removed all reads of legacy_col
    ```

`pnpm db:migrate` uses the same runner and connection guards (`DATABASE_MIGRATION_URL` required in production, port 6543 rejected) and refuses to run without a ledger.
