import { describe, expect, it, vi } from 'vitest';
import {
  BugReportError,
  buildBugReportIssue,
  redactPathname,
  type BugReportInput,
} from '@/lib/bug-report/issue';
import { createGithubIssue, githubIssueConfig } from '@/lib/bug-report/github';

const report = (overrides: Partial<BugReportInput> = {}): BugReportInput => ({
  title: 'Week view is empty',
  description: 'I opened the week view and nobody was listed.',
  pathname: '/today',
  device: 'mobile',
  ...overrides,
});

describe('buildBugReportIssue', () => {
  it('labels the issue as an in-app bug report from the reporting device', () => {
    expect(buildBugReportIssue(report()).labels).toEqual(['bug', 'user-report', 'device: mobile']);
    expect(buildBugReportIssue(report({ device: 'desktop' })).labels).toContain('device: desktop');
  });

  it('falls back to desktop for an unknown device', () => {
    const issue = buildBugReportIssue(report({ device: 'fridge' as never }));
    expect(issue.labels).toContain('device: desktop');
  });

  it('prefixes the title and records page, device and deployment', () => {
    const issue = buildBugReportIssue(report({ viewport: '390x844' }), {
      environment: 'production',
      commitSha: 'abc123',
      userAgent: 'Mozilla/5.0 (iPhone)',
    });
    expect(issue.title).toBe('[User report] Week view is empty');
    expect(issue.body).toContain('| Page | `/today` |');
    expect(issue.body).toContain('| Device | mobile (390x844) |');
    expect(issue.body).toContain('| Environment | production |');
    expect(issue.body).toContain('| Commit | abc123 |');
    expect(issue.body).toContain('Mozilla/5.0 (iPhone)');
  });

  it('never pings people or links issues from reporter text', () => {
    const issue = buildBugReportIssue(
      report({ title: 'Ask @peter about #12', description: 'cc @maria, see #34 please' })
    );
    expect(issue.title).not.toMatch(/@peter|#12/);
    expect(issue.body).not.toMatch(/@maria|#34/);
    expect(issue.body).toContain('@​maria');
  });

  it('keeps reporter text inside its code fence', () => {
    const issue = buildBugReportIssue(report({ description: 'before\n```\n# heading\n```' }));
    expect(issue.body).toContain('````text\nbefore\n```\n# heading\n```\n````');
  });

  it.each([
    [{ title: 'no' }, /title/],
    [{ title: 'x'.repeat(121) }, /title/],
    [{ description: 'short' }, /Describe/],
    [{ description: 'x'.repeat(4001) }, /description/],
  ])('rejects %o', (overrides, message) => {
    expect(() => buildBugReportIssue(report(overrides))).toThrow(BugReportError);
    expect(() => buildBugReportIssue(report(overrides))).toThrow(message);
  });
});

describe('redactPathname', () => {
  it('drops query strings and colleague ids', () => {
    expect(redactPathname('/today?week=2026-11-23')).toBe('/today');
    expect(redactPathname('/employee-stats/people/U123ABC')).toBe(
      '/employee-stats/people/[userId]'
    );
    expect(redactPathname('https://evil.example')).toBe('(unknown)');
  });
});

describe('githubIssueConfig', () => {
  it('is off without a token and defaults to this repository', () => {
    expect(githubIssueConfig({})).toBeNull();
    expect(githubIssueConfig({ GITHUB_ISSUES_TOKEN: 't' })).toEqual({
      token: 't',
      repo: 'TobiasRoland123/work',
    });
  });

  it('rejects a malformed repository', () => {
    expect(() =>
      githubIssueConfig({
        GITHUB_ISSUES_TOKEN: 't',
        GITHUB_ISSUES_REPO: 'nope',
      })
    ).toThrow(/GITHUB_ISSUES_REPO/);
  });
});

describe('createGithubIssue', () => {
  const draft = { title: 't', body: 'b', labels: ['bug'] };

  it('posts the issue and returns its link', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ number: 7, html_url: 'https://github.com/o/r/issues/7' }, { status: 201 })
    );
    await expect(
      createGithubIssue(draft, { token: 'secret', repo: 'o/r' }, fetchImpl)
    ).resolves.toEqual({ number: 7, url: 'https://github.com/o/r/issues/7' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/o/r/issues');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret');
    expect(JSON.parse(init.body as string)).toEqual(draft);
  });

  it('throws when GitHub refuses', async () => {
    const fetchImpl = vi.fn(async () => new Response('Bad credentials', { status: 401 }));
    await expect(createGithubIssue(draft, { token: 'x', repo: 'o/r' }, fetchImpl)).rejects.toThrow(
      /401/
    );
  });
});
