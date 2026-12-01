/**
 * Static SQL linter for new database migrations. Enforces backward-compatible (expand-only)
 * migrations by default so production deploys and Vercel Instant Rollbacks remain safe.
 *
 * Files that intentionally perform a contract step after code has stopped reading the old
 * schema can opt out with a comment including a reason:
 *   -- migration-lint: allow-breaking <reason>
 */

export type MigrationLintRule =
  | 'drop-table'
  | 'drop-column'
  | 'rename'
  | 'alter-column-type'
  | 'set-not-null-without-default'
  | 'drop-enum-value';

export type MigrationLintViolation = {
  rule: MigrationLintRule;
  message: string;
  statement: string;
};

export type MigrationLintResult = {
  ok: boolean;
  optedOut: boolean;
  optOutReason?: string;
  violations: MigrationLintViolation[];
};

const OPT_OUT_PATTERN = /^[ \t]*--[ \t]*migration-lint:[ \t]*allow-breaking[ \t]+(\S.*)$/im;

const IDENTIFIER_PATTERN = `(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)`;
const QUALIFIED_NAME_PATTERN = `(?:${IDENTIFIER_PATTERN}\\.)?${IDENTIFIER_PATTERN}`;
const ALTER_TABLE_HEADER = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${QUALIFIED_NAME_PATTERN})\\s+([\\s\\S]+)$`,
  'i'
);

const NON_COLUMN_DROP_KEYWORDS = new Set([
  'CONSTRAINT',
  'DEFAULT',
  'NOT',
  'IDENTITY',
  'EXPRESSION',
  'STATISTICS',
  'STORAGE',
  'POLICY',
  'TRIGGER',
  'RULE',
]);

/**
 * Strips SQL comments and replaces string literal contents with empty quotes so keywords
 * inside comments or string literals do not trigger lint rules or split statements.
 */
function stripCommentsAndStrings(sql: string): string {
  let out = '';
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Single-line comment (-- ...), including Drizzle's `--> statement-breakpoint`.
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }

    // Block comment (/* ... */), supporting PostgreSQL nesting.
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal ('...' with '' escape).
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += "''";
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$ or $$...$$).
    if (ch === '$') {
      const rest = sql.slice(i);
      const tagMatch = /^\$[a-zA-Z0-9_]*\$/.exec(rest);
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? sql.length : end + tag.length;
        out += "''";
        continue;
      }
    }

    // Preserve double-quoted identifiers verbatim.
    if (ch === '"') {
      let ident = '"';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '""';
          i += 2;
        } else if (sql[i] === '"') {
          ident += '"';
          i += 1;
          break;
        } else {
          ident += sql[i];
          i += 1;
        }
      }
      out += ident;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function splitTopLevel(input: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuotes = false;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '"') {
      if (inQuotes && input[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes) continue;

    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === separator && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function normalizeIdentifier(raw: string): string {
  const parts = raw.split('.').map((part) => {
    const trimmed = part.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/""/g, '"');
    }
    return trimmed.toLowerCase();
  });
  if (parts.length === 2 && parts[0] === 'public') return parts[1];
  return parts.join('.');
}

function summarizeStatement(statement: string): string {
  const collapsed = statement.replace(/\s+/g, ' ').trim();
  return collapsed.length > 140 ? `${collapsed.slice(0, 137)}...` : collapsed;
}

/**
 * Lints a migration SQL file for statements that are not backward-compatible with the
 * currently running application deployment.
 */
export function lintMigrationSql(sql: string): MigrationLintResult {
  const optOutMatch = OPT_OUT_PATTERN.exec(sql);
  if (optOutMatch && optOutMatch[1].trim().length > 0) {
    return {
      ok: true,
      optedOut: true,
      optOutReason: optOutMatch[1].trim(),
      violations: [],
    };
  }

  const cleaned = stripCommentsAndStrings(sql);
  const statements = splitTopLevel(cleaned, ';')
    .map((statement) => statement.trim())
    .filter(Boolean);

  const violations: MigrationLintViolation[] = [];
  const columnsWithDefault = new Set<string>();

  for (const statement of statements) {
    const summary = summarizeStatement(statement);

    if (/^\s*DROP\s+TABLE\b/i.test(statement)) {
      violations.push({
        rule: 'drop-table',
        message:
          'DROP TABLE breaks the currently serving deployment and Instant Rollback. Use expand-then-contract across two deploys.',
        statement: summary,
      });
      continue;
    }

    if (
      /^\s*DROP\s+TYPE\b/i.test(statement) ||
      /^\s*ALTER\s+TYPE\b[\s\S]*?\bDROP\s+VALUE\b/i.test(statement) ||
      /^\s*DELETE\s+FROM\s+(?:pg_catalog\.)?pg_enum\b/i.test(statement)
    ) {
      violations.push({
        rule: 'drop-enum-value',
        message:
          'Dropping an enum type or enum value breaks older code and existing rows. Keep old values or opt out explicitly in a contract migration.',
        statement: summary,
      });
      continue;
    }

    if (
      /^\s*ALTER\s+(?:TABLE|TYPE|INDEX|SEQUENCE|VIEW|MATERIALIZED\s+VIEW|SCHEMA)\b[\s\S]*?\bRENAME\b/i.test(
        statement
      )
    ) {
      violations.push({
        rule: 'rename',
        message:
          'RENAME breaks queries from the currently serving deployment. Add the new name, backfill, deploy code, then drop the old name in a later deploy.',
        statement: summary,
      });
      continue;
    }

    const alterTableMatch = ALTER_TABLE_HEADER.exec(statement);
    if (!alterTableMatch) continue;

    const table = normalizeIdentifier(alterTableMatch[1]);
    const actions = splitTopLevel(alterTableMatch[2], ',')
      .map((action) => action.trim())
      .filter(Boolean);

    // Record SET/DROP DEFAULT actions in this statement first so multi-action ALTER TABLE
    // statements that set a default and NOT NULL together are recognized.
    for (const action of actions) {
      const setDefaultMatch = new RegExp(
        `^ALTER\\s+(?:COLUMN\\s+)?(${IDENTIFIER_PATTERN})\\s+SET\\s+DEFAULT\\b`,
        'i'
      ).exec(action);
      if (setDefaultMatch) {
        columnsWithDefault.add(`${table}.${normalizeIdentifier(setDefaultMatch[1])}`);
      }
      const dropDefaultMatch = new RegExp(
        `^ALTER\\s+(?:COLUMN\\s+)?(${IDENTIFIER_PATTERN})\\s+DROP\\s+DEFAULT\\b`,
        'i'
      ).exec(action);
      if (dropDefaultMatch) {
        columnsWithDefault.delete(`${table}.${normalizeIdentifier(dropDefaultMatch[1])}`);
      }
    }

    for (const action of actions) {
      // DROP COLUMN (explicit or PostgreSQL shorthand `DROP [IF EXISTS] col`)
      if (/^DROP\s+COLUMN\b/i.test(action)) {
        violations.push({
          rule: 'drop-column',
          message:
            'DROP COLUMN breaks queries from the currently serving deployment. Stop referencing the column first, then drop it in a follow-up contract deploy.',
          statement: summary,
        });
        continue;
      }

      const shorthandDrop = new RegExp(
        `^DROP\\s+(?:IF\\s+EXISTS\\s+)?(${IDENTIFIER_PATTERN})(?:\\s+(?:RESTRICT|CASCADE))?$`,
        'i'
      ).exec(action);
      if (shorthandDrop && !NON_COLUMN_DROP_KEYWORDS.has(shorthandDrop[1].toUpperCase())) {
        violations.push({
          rule: 'drop-column',
          message:
            'DROP COLUMN breaks queries from the currently serving deployment. Stop referencing the column first, then drop it in a follow-up contract deploy.',
          statement: summary,
        });
        continue;
      }

      // ALTER [COLUMN] col [SET DATA] TYPE ...
      if (
        new RegExp(
          `^ALTER\\s+(?:COLUMN\\s+)?(${IDENTIFIER_PATTERN})\\s+(?:SET\\s+DATA\\s+)?TYPE\\b`,
          'i'
        ).test(action)
      ) {
        violations.push({
          rule: 'alter-column-type',
          message:
            'ALTER COLUMN ... TYPE can lock tables and break the currently serving deployment. Add a new column, backfill, and switch over across two deploys.',
          statement: summary,
        });
        continue;
      }

      // ALTER [COLUMN] col SET NOT NULL (without a default set in this migration)
      const setNotNullMatch = new RegExp(
        `^ALTER\\s+(?:COLUMN\\s+)?(${IDENTIFIER_PATTERN})\\s+SET\\s+NOT\\s+NULL\\b`,
        'i'
      ).exec(action);
      if (setNotNullMatch) {
        const col = normalizeIdentifier(setNotNullMatch[1]);
        if (!columnsWithDefault.has(`${table}.${col}`)) {
          violations.push({
            rule: 'set-not-null-without-default',
            message:
              'SET NOT NULL without a DEFAULT can fail on existing NULL rows and breaks older code that inserts without this column. Add a DEFAULT or backfill across two deploys.',
            statement: summary,
          });
        }
        continue;
      }

      // ADD [COLUMN] [IF NOT EXISTS] col ... NOT NULL (without DEFAULT / GENERATED / SERIAL)
      const addColumnMatch = new RegExp(
        `^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENTIFIER_PATTERN})\\s+([\\s\\S]+)$`,
        'i'
      ).exec(action);
      if (
        addColumnMatch &&
        !/^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b/i.test(addColumnMatch[1])
      ) {
        const definition = addColumnMatch[2];
        const hasNotNull = /\bNOT\s+NULL\b/i.test(definition);
        const hasDefault =
          /\bDEFAULT\b/i.test(definition) ||
          /\bGENERATED\b/i.test(definition) ||
          /\b(?:SMALL|BIG)?SERIAL\b/i.test(definition);
        if (hasNotNull && !hasDefault) {
          violations.push({
            rule: 'set-not-null-without-default',
            message:
              'ADD COLUMN ... NOT NULL without a DEFAULT fails on non-empty tables and breaks older code that omits the new column on INSERT. Add a DEFAULT or add it nullable first.',
            statement: summary,
          });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    optedOut: false,
    violations,
  };
}
