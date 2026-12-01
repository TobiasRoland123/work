'use server';
import { headers } from 'next/headers';
import { requireUserId } from '@/lib/auth/require-user';
import { isSandbox } from '@/lib/sandbox/enabled';
import { createGithubIssue, githubIssueConfig } from '@/lib/bug-report/github';
import { BugReportError, buildBugReportIssue, type BugReportInput } from '@/lib/bug-report/issue';

export type BugReportResult = { ok: true; issueUrl: string | null } | { ok: false; error: string };

// Best effort against accidental floods; serverless instances each keep their own window.
const WINDOW_MS = 10 * 60_000;
const MAX_REPORTS_PER_WINDOW = 5;
const recentReports = new Map<string, number[]>();

function throttled(userId: string, now = Date.now()) {
  const recent = (recentReports.get(userId) ?? []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= MAX_REPORTS_PER_WINDOW) return true;
  recentReports.set(userId, [...recent, now]);
  return false;
}

/** Files the signed-in person's bug report as an anonymous GitHub issue. */
export async function reportBugAction(input: BugReportInput): Promise<BugReportResult> {
  const userId = await requireUserId();
  try {
    const draft = buildBugReportIssue(input, {
      userAgent: (await headers()).get('user-agent'),
      commitSha: process.env.VERCEL_GIT_COMMIT_SHA,
      environment: process.env.VERCEL_ENV ?? (isSandbox() ? 'local' : null),
    });
    const config = githubIssueConfig();
    if (!config) {
      // Local development files nothing unless a token is set on purpose.
      if (isSandbox()) {
        console.info('[bug report] GITHUB_ISSUES_TOKEN is not set; not filed:\n', draft);
        return { ok: true, issueUrl: null };
      }
      console.error('[bug report] GITHUB_ISSUES_TOKEN is not set');
      return { ok: false, error: 'Bug reports are not set up yet. Please tell us in Slack.' };
    }
    if (throttled(userId)) {
      return { ok: false, error: 'You have sent several reports just now. Try again later.' };
    }
    const issue = await createGithubIssue(draft, config);
    return { ok: true, issueUrl: issue.url };
  } catch (error) {
    if (error instanceof BugReportError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: 'Something went wrong, the report was not sent.' };
  }
}
