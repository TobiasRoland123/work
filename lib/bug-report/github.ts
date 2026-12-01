import type { GithubIssueDraft } from './issue';

export const DEFAULT_BUG_REPORT_REPO = 'TobiasRoland123/work';

export type GithubIssueConfig = {
  /** Fine-grained token with Issues read and write on the repository. */
  token: string;
  /** `owner/name`. */
  repo: string;
};

/** Configuration from the environment, or null when bug reports are not set up. */
export function githubIssueConfig(
  env: Record<string, string | undefined> = process.env
): GithubIssueConfig | null {
  const token = env.GITHUB_ISSUES_TOKEN?.trim();
  if (!token) return null;
  const repo = env.GITHUB_ISSUES_REPO?.trim() || DEFAULT_BUG_REPORT_REPO;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Invalid GITHUB_ISSUES_REPO: ${repo}`);
  return { token, repo };
}

export async function createGithubIssue(
  draft: GithubIssueDraft,
  config: GithubIssueConfig,
  fetchImpl: typeof fetch = fetch
): Promise<{ number: number; url: string }> {
  const response = await fetchImpl(`https://api.github.com/repos/${config.repo}/issues`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'work-bug-report',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify(draft),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`GitHub issue creation failed (${response.status}): ${detail.slice(0, 300)}`);
  }
  const issue = (await response.json()) as { number: number; html_url: string };
  return { number: issue.number, url: issue.html_url };
}
