import type { BugReportResult } from '@/app/actions/bugReportActions';

// Browser component tests cannot load the server action, which pulls in the database client.
export async function reportBugAction(): Promise<BugReportResult> {
  return { ok: true, issueUrl: null };
}
