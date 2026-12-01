// A Bug Report is filed as an issue in the public GitHub repository. It is anonymous:
// nothing identifying the reporter, nor any colleague's id, may reach the issue.

export const BUG_REPORT_TITLE_MAX = 120;
export const BUG_REPORT_DESCRIPTION_MAX = 4000;
const BUG_REPORT_TITLE_MIN = 4;
const BUG_REPORT_DESCRIPTION_MIN = 10;

export const BUG_REPORT_DEVICES = ['mobile', 'desktop'] as const;
export type BugReportDevice = (typeof BUG_REPORT_DEVICES)[number];

/** Labels every in-app report gets, plus one for the device it was sent from. */
export const BUG_REPORT_LABELS = ['bug', 'user-report'] as const;
export const deviceLabel = (device: BugReportDevice) => `device: ${device}`;

export type BugReportInput = {
  title: string;
  description: string;
  pathname: string;
  device: BugReportDevice;
  viewport?: string;
};

export type BugReportContext = {
  userAgent?: string | null;
  /** Deployed commit, so the report can be matched to the code that ran. */
  commitSha?: string | null;
  environment?: string | null;
};

export type GithubIssueDraft = { title: string; body: string; labels: string[] };

export class BugReportError extends Error {}

// Paths that carry a colleague's id. Keep in sync with dynamic routes under app/(authenticated).
const DYNAMIC_ROUTES: [RegExp, string][] = [
  [/^\/employee-stats\/people\/[^/]+/, '/employee-stats/people/[userId]'],
];

/** The page the report was sent from, without query string or colleague ids. */
export function redactPathname(pathname: string) {
  const path = pathname.split(/[?#]/, 1)[0] || '/';
  if (!path.startsWith('/')) return '(unknown)';
  for (const [pattern, replacement] of DYNAMIC_ROUTES) {
    if (pattern.test(path)) return path.replace(pattern, replacement);
  }
  return path.slice(0, 200);
}

/** Stops `@name` and `#123` in reporter text from pinging people or linking issues. */
function defuseReferences(text: string) {
  return text.replace(/@(?=\w)/g, '@​').replace(/#(?=\d)/g, '#​');
}

/** A fence longer than any backtick run in the text, so the text cannot close it. */
function fenced(text: string) {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${text}\n${fence}`;
}

const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();

export function validateBugReport(input: BugReportInput): BugReportInput {
  const title = oneLine(String(input.title ?? ''));
  const description = String(input.description ?? '').trim();
  if (title.length < BUG_REPORT_TITLE_MIN)
    throw new BugReportError('Give the report a short title.');
  if (title.length > BUG_REPORT_TITLE_MAX)
    throw new BugReportError(`Keep the title under ${BUG_REPORT_TITLE_MAX} characters.`);
  if (description.length < BUG_REPORT_DESCRIPTION_MIN)
    throw new BugReportError('Describe what happened in a few words.');
  if (description.length > BUG_REPORT_DESCRIPTION_MAX)
    throw new BugReportError(
      `Keep the description under ${BUG_REPORT_DESCRIPTION_MAX} characters.`
    );
  const device: BugReportDevice = BUG_REPORT_DEVICES.includes(input.device)
    ? input.device
    : 'desktop';
  const viewport = /^\d{2,5}x\d{2,5}$/.test(input.viewport ?? '') ? input.viewport : undefined;
  return { title, description, pathname: String(input.pathname ?? ''), device, viewport };
}

export function buildBugReportIssue(
  input: BugReportInput,
  context: BugReportContext = {}
): GithubIssueDraft {
  const report = validateBugReport(input);
  const details = [
    `| | |`,
    `| --- | --- |`,
    `| Page | \`${redactPathname(report.pathname)}\` |`,
    `| Device | ${report.device}${report.viewport ? ` (${report.viewport})` : ''} |`,
    context.environment && `| Environment | ${oneLine(context.environment)} |`,
    context.commitSha && `| Commit | ${oneLine(context.commitSha).slice(0, 40)} |`,
    context.userAgent &&
      `| Browser | \`${oneLine(context.userAgent).replace(/[`|]/g, '').slice(0, 300)}\` |`,
  ].filter(Boolean);

  const body = [
    '_Reported from inside WØRK by an anonymous colleague._',
    '',
    '### What happened',
    '',
    fenced(defuseReferences(report.description)),
    '',
    '### Where',
    '',
    ...details,
  ].join('\n');

  return {
    title: `[User report] ${defuseReferences(report.title)}`,
    body,
    labels: [...BUG_REPORT_LABELS, deviceLabel(report.device)],
  };
}
