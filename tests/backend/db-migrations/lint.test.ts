import { describe, expect, it } from 'vitest';
import { lintMigrationSql } from '@/lib/db-migrations/lint';

describe('lintMigrationSql', () => {
  describe('allows backward-compatible (expand) migrations', () => {
    it('allows creating tables with NOT NULL columns, RLS, and indexes', () => {
      const sql = `
        CREATE TABLE "public"."feature_flags" (
          "key" text PRIMARY KEY NOT NULL,
          "enabled" boolean DEFAULT false NOT NULL,
          "created_at" timestamp with time zone DEFAULT now() NOT NULL
        );
        --> statement-breakpoint
        ALTER TABLE "feature_flags" ENABLE ROW LEVEL SECURITY;
        --> statement-breakpoint
        CREATE INDEX "feature_flags_enabled_idx" ON "feature_flags" USING btree ("enabled");
      `;
      expect(lintMigrationSql(sql)).toEqual({ ok: true, optedOut: false, violations: [] });
    });

    it('allows adding nullable columns and NOT NULL columns with a DEFAULT', () => {
      const sql = `
        ALTER TABLE "users" ADD COLUMN "nickname" text;
        --> statement-breakpoint
        ALTER TABLE "users" ADD COLUMN "is_verified" boolean DEFAULT false NOT NULL;
        --> statement-breakpoint
        ALTER TABLE "users" ADD COLUMN "seq_no" serial NOT NULL;
      `;
      expect(lintMigrationSql(sql)).toEqual({ ok: true, optedOut: false, violations: [] });
    });

    it('allows SET NOT NULL when a DEFAULT was set in the same migration', () => {
      const multiStatement = `
        ALTER TABLE "users" ALTER COLUMN "profile_picture" SET DEFAULT '';
        --> statement-breakpoint
        ALTER TABLE "users" ALTER COLUMN "profile_picture" SET NOT NULL;
      `;
      expect(lintMigrationSql(multiStatement)).toEqual({
        ok: true,
        optedOut: false,
        violations: [],
      });

      const singleStatement = `
        ALTER TABLE "public"."users"
          ALTER COLUMN "profile_picture" SET DEFAULT '',
          ALTER COLUMN "profile_picture" SET NOT NULL;
      `;
      expect(lintMigrationSql(singleStatement)).toEqual({
        ok: true,
        optedOut: false,
        violations: [],
      });
    });

    it('allows DROP NOT NULL, DROP DEFAULT, DROP CONSTRAINT, and ADD VALUE on enums', () => {
      const sql = `
        ALTER TABLE "status" ALTER COLUMN "status" DROP NOT NULL;
        ALTER TABLE "users" ALTER COLUMN "first_name" DROP DEFAULT;
        ALTER TABLE "status" DROP CONSTRAINT "status_user_id_users_id_fk";
        ALTER TYPE "public"."user_status" ADD VALUE 'REMOTE';
      `;
      expect(lintMigrationSql(sql)).toEqual({ ok: true, optedOut: false, violations: [] });
    });

    it('ignores breaking keywords inside comments and string literals', () => {
      const sql = `
        -- DROP TABLE users; ALTER TABLE users DROP COLUMN email;
        /* RENAME COLUMN old TO new; /* nested DROP TYPE foo; */ */
        ALTER TABLE "notes" ADD COLUMN "label" text DEFAULT 'DROP TABLE users; ALTER TYPE x RENAME TO y';
        INSERT INTO "notes" ("label") VALUES ($$ALTER TABLE users DROP COLUMN email;$$);
      `;
      expect(lintMigrationSql(sql)).toEqual({ ok: true, optedOut: false, violations: [] });
    });
  });

  describe('flags breaking statements', () => {
    it('flags DROP TABLE', () => {
      const result = lintMigrationSql('DROP TABLE IF EXISTS "legacy_sessions";');
      expect(result.ok).toBe(false);
      expect(result.violations.map((v) => v.rule)).toEqual(['drop-table']);
    });

    it('flags DROP COLUMN (both explicit and PostgreSQL shorthand)', () => {
      const explicit = lintMigrationSql('ALTER TABLE "users" DROP COLUMN "password";');
      expect(explicit.ok).toBe(false);
      expect(explicit.violations.map((v) => v.rule)).toEqual(['drop-column']);

      const shorthand = lintMigrationSql('ALTER TABLE "users" DROP IF EXISTS "password" CASCADE;');
      expect(shorthand.ok).toBe(false);
      expect(shorthand.violations.map((v) => v.rule)).toEqual(['drop-column']);
    });

    it('flags RENAME on tables, columns, indexes, and enum types/values', () => {
      for (const sql of [
        'ALTER TABLE "users" RENAME TO "people";',
        'ALTER TABLE "users" RENAME COLUMN "organisation_id" TO "org_id";',
        'ALTER TYPE "public"."system_role" RENAME TO "system_role_legacy";',
        'ALTER TYPE "public"."user_status" RENAME VALUE \'AWAY\' TO \'OFFLINE\';',
        'ALTER INDEX "old_idx" RENAME TO "new_idx";',
      ]) {
        const result = lintMigrationSql(sql);
        expect(result.ok, sql).toBe(false);
        expect(result.violations.map((v) => v.rule), sql).toEqual(['rename']);
      }
    });

    it('flags ALTER COLUMN ... TYPE and SET DATA TYPE', () => {
      const setDataType = lintMigrationSql(
        'ALTER TABLE "users" ALTER COLUMN "email" SET DATA TYPE varchar(100);'
      );
      expect(setDataType.ok).toBe(false);
      expect(setDataType.violations.map((v) => v.rule)).toEqual(['alter-column-type']);

      const shortType = lintMigrationSql(
        'ALTER TABLE "users" ALTER "system_role" TYPE "public"."system_role";'
      );
      expect(shortType.ok).toBe(false);
      expect(shortType.violations.map((v) => v.rule)).toEqual(['alter-column-type']);
    });

    it('flags SET NOT NULL and ADD COLUMN ... NOT NULL without a default', () => {
      const setNotNull = lintMigrationSql(
        'ALTER TABLE "users" ALTER COLUMN "slack_user_id" SET NOT NULL;'
      );
      expect(setNotNull.ok).toBe(false);
      expect(setNotNull.violations.map((v) => v.rule)).toEqual(['set-not-null-without-default']);

      const addNotNull = lintMigrationSql(
        'ALTER TABLE "users" ADD COLUMN "department" text NOT NULL;'
      );
      expect(addNotNull.ok).toBe(false);
      expect(addNotNull.violations.map((v) => v.rule)).toEqual(['set-not-null-without-default']);

      const droppedDefault = lintMigrationSql(`
        ALTER TABLE "users" ALTER COLUMN "nickname" SET DEFAULT '';
        ALTER TABLE "users" ALTER COLUMN "nickname" DROP DEFAULT;
        ALTER TABLE "users" ALTER COLUMN "nickname" SET NOT NULL;
      `);
      expect(droppedDefault.ok).toBe(false);
      expect(droppedDefault.violations.map((v) => v.rule)).toEqual([
        'set-not-null-without-default',
      ]);
    });

    it('flags dropping enum types or enum values', () => {
      for (const sql of [
        'DROP TYPE "public"."system_role_legacy";',
        'ALTER TYPE "public"."user_status" DROP VALUE \'LEGACY\';',
        "DELETE FROM pg_enum WHERE enumlabel = 'LEGACY';",
      ]) {
        const result = lintMigrationSql(sql);
        expect(result.ok, sql).toBe(false);
        expect(result.violations.map((v) => v.rule), sql).toEqual(['drop-enum-value']);
      }
    });
  });

  describe('opt-out comment', () => {
    it('allows breaking statements when an explicit reason is provided', () => {
      const sql = `
        -- migration-lint: allow-breaking contract deploy after 2026-12-01 removed all reads
        ALTER TABLE "users" DROP COLUMN "can_review_messages";
        DROP TABLE "employee_stats_access";
      `;
      expect(lintMigrationSql(sql)).toEqual({
        ok: true,
        optedOut: true,
        optOutReason: 'contract deploy after 2026-12-01 removed all reads',
        violations: [],
      });
    });

    it('does not opt out when the reason is missing', () => {
      const sql = `
        -- migration-lint: allow-breaking
        ALTER TABLE "users" DROP COLUMN "can_review_messages";
      `;
      const result = lintMigrationSql(sql);
      expect(result.ok).toBe(false);
      expect(result.optedOut).toBe(false);
      expect(result.violations.map((v) => v.rule)).toEqual(['drop-column']);
    });
  });
});
