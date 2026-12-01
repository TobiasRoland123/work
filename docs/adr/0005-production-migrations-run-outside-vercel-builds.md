---
status: accepted
---

# Production migrations run outside Vercel builds

Running `pnpm db:deploy-migrate && pnpm build` inside Vercel's build step (ADR 0004, formerly numbered 0003) created five operational hazards:

1. If `next build` failed after migrations applied, the database was already mutated while the previous deployment kept serving, and Vercel Instant Rollback could never reverse a migration.
2. `SKIP_DEPLOY_MIGRATIONS=1` allowed builds to skip migrations silently if left set.
3. The runner took an unbounded session-level `pg_advisory_lock` over `DATABASE_URL` (which in Supabase production may use the transaction pooler on port 6543, where lock and unlock can land on different backend sessions).
4. The runner checked ordering timestamps but never compared recorded SHA-256 checksums against `db/*.sql`.
5. Migration SQL was never executed or linted in CI; development and backend tests pushed `db/schema.ts` directly.

Production deploys now run in three serialized stages via `.github/workflows/deploy-production.yml` on pushes to `main` (and `workflow_dispatch`), under a single `production-deploy` concurrency group (`cancel-in-progress: false`):

1. **Build**: `pnpm build` runs first. If the build fails, migrations never run and production is untouched.
2. **Migrate**: `pnpm db:deploy-migrate` applies pending migrations against a dedicated `DATABASE_MIGRATION_URL` secret (direct or session-pooler connection; port 6543 and `pgbouncer=true` are rejected). The runner acquires `pg_try_advisory_lock` in a retry loop bounded by a 2-minute deadline, sets session `lock_timeout` (`10s`) and `statement_timeout` (`5min`), and verifies every already-applied ledger entry's SHA-256 checksum against `db/*.sql`.
3. **Deploy**: After migrations succeed, the workflow checks that `origin/main` is still at `$GITHUB_SHA` and triggers `VERCEL_PRODUCTION_DEPLOY_HOOK`. If a newer commit has already landed on `main`, the deploy hook is deferred to the queued workflow run so Vercel never builds a newer commit before its migrations have applied.

`vercel.json` is build-only (`"buildCommand": "pnpm build"`) and disables automatic Git-push production deployments on `main` (`"git": { "deploymentEnabled": { "main": false } }`) while keeping automatic preview deployments on all other branches. Previews never run migrations against the production database.

## Considered options

**Turning off Vercel auto-promotion and running `vercel promote` after migrating** was rejected. It requires an account-scoped `VERCEL_TOKEN` in GitHub secrets, polling Vercel's deployment API to match the commit SHA, and relies on auto-promotion controls that are less straightforward on Vercel Hobby than a single branch-scoped Deploy Hook.

**Running migrations in parallel with Vercel's automatic `main` deploy** (relying solely on additive migrations) was rejected. If Vercel builds and promotes a commit faster than GitHub Actions finishes applying a new table or column, live traffic hits the new code before its schema exists—reintroducing the exact failure mode ADR 0004 was written to prevent.

## Consequences

- Production deploys require two GitHub Actions secrets (`DATABASE_MIGRATION_URL` pointing to a direct or session-pooler URL, and `VERCEL_PRODUCTION_DEPLOY_HOOK` created for `main` in Vercel Project Settings -> Git -> Deploy Hooks).
- `SKIP_DEPLOY_MIGRATIONS` and `NEXT_PUBLIC_DATABASE_URL` are removed; setting `SKIP_DEPLOY_MIGRATIONS` fails fast instead of silently skipping.
- Because migrations still run before the new code goes live—and Instant Rollback can revert code without reverting the database—every migration must follow the expand-then-contract pattern. A dedicated `migration-check` CI job verifies migrations against an empty PostgreSQL 16 database, checks `drizzle-kit` journal/schema drift, and lints new PR migration SQL for breaking statements unless explicitly opted out with `-- migration-lint: allow-breaking <reason>`.
- Preview deployments remain build-only by default. A dedicated preview environment with its own database can still opt in explicitly via `DEPLOY_MIGRATIONS_PREVIEW=1` (using `DATABASE_MIGRATION_URL` or `DATABASE_URL`, never port 6543).
