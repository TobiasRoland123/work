/**
 * Lints new migration SQL files for statements that break backward compatibility with the
 * currently serving production deployment.
 *
 * Usage:
 *   pnpm exec tsx scripts/lint-migrations.ts --base origin/develop
 *   pnpm exec tsx scripts/lint-migrations.ts db/0054_example.sql
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { lintMigrationSql } from '../lib/db-migrations/lint';

function gitDiffFiles(base: string, filter: 'A' | 'M'): string[] {
  const output = execFileSync(
    'git',
    ['diff', '--name-only', `--diff-filter=${filter}`, `${base}...HEAD`, '--', 'db/*.sql'],
    { encoding: 'utf8' }
  );
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function main() {
  const args = process.argv.slice(2);
  let files: string[] = [];

  const baseIndex = args.indexOf('--base');
  if (baseIndex !== -1) {
    const base = args[baseIndex + 1];
    if (!base || base.startsWith('--')) {
      console.error('Pass a git ref after --base, for example --base origin/develop.');
      process.exitCode = 1;
      return;
    }

    const modified = gitDiffFiles(base, 'M');
    if (modified.length) {
      console.error(
        `Existing migration SQL files must not be edited (applied checksums will fail in production): ${modified.join(', ')}. ` +
          'Create a new migration file instead.'
      );
      process.exitCode = 1;
      return;
    }

    files = gitDiffFiles(base, 'A');
  } else {
    files = args;
  }

  if (!files.length) {
    console.info('Migration SQL lint: no new migration files to check.');
    return;
  }

  let failed = false;
  for (const file of files) {
    const sql = readFileSync(file, 'utf8');
    const result = lintMigrationSql(sql);
    if (result.optedOut) {
      console.info(
        `Migration SQL lint: ${file} opted out (${result.optOutReason ?? 'reason provided'}).`
      );
      continue;
    }
    if (!result.ok) {
      failed = true;
      console.error(`Migration SQL lint failed for ${file}:`);
      for (const violation of result.violations) {
        console.error(`  - [${violation.rule}] ${violation.message}`);
        console.error(`    Statement: ${violation.statement}`);
      }
      console.error(
        '  If this is an intentional contract migration after code stopped using the old schema, ' +
          'add a top-of-file comment: -- migration-lint: allow-breaking <reason>'
      );
    } else {
      console.info(`Migration SQL lint: ${file} OK.`);
    }
  }

  if (failed) process.exitCode = 1;
}

main();
