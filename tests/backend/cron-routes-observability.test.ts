import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runEchoJob: vi.fn(),
  seedSlackUsers: vi.fn(),
  cleanupExpiredSlackMessages: vi.fn(),
  reportError: vi.fn(),
  reportEvent: vi.fn(),
}));

vi.mock('@/lib/services/echoService', () => ({
  runEchoJob: mocks.runEchoJob,
}));
vi.mock('@/scripts/seed', () => ({
  seedSlackUsers: mocks.seedSlackUsers,
}));
vi.mock('@/lib/slack/inbox', () => ({
  cleanupExpiredSlackMessages: mocks.cleanupExpiredSlackMessages,
}));
vi.mock('@/lib/observability', () => ({
  reportError: mocks.reportError,
  reportEvent: mocks.reportEvent,
}));

import { GET as echoesRoute } from '@/app/api/echoes/route';
import { GET as checkUsersRoute } from '@/app/api/check-users/route';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CRON_SECRET', 'cron-test-secret');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('cron route observability', () => {
  it('captures and reports errors thrown by /api/echoes instead of dropping them', async () => {
    const boom = Object.assign(new Error('Slack missing_scope secret'), {
      errorCode: 'missing_scope',
    });
    mocks.runEchoJob.mockRejectedValueOnce(boom);

    const response = await echoesRoute(
      new Request('https://work.example/api/echoes', {
        headers: { authorization: 'Bearer cron-test-secret' },
      })
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Echo job failed' });
    expect(mocks.reportError).toHaveBeenCalledExactlyOnceWith(boom, {
      event: 'echo_job',
      route: '/api/echoes',
      outcome: 'failed',
    });
  });

  it('reports echo counts via reportEvent on success', async () => {
    mocks.runEchoJob.mockResolvedValueOnce({
      posted: 2,
      retrying: 0,
      updated: 1,
      failed: 0,
      withdrawn: 0,
    });

    const response = await echoesRoute(
      new Request('https://work.example/api/echoes', {
        headers: { authorization: 'Bearer cron-test-secret' },
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.reportEvent).toHaveBeenCalledExactlyOnceWith('echo_job', {
      route: '/api/echoes',
      outcome: 'ok',
      posted: 2,
      retrying: 0,
      updated: 1,
      failed: 0,
      withdrawn: 0,
    });
  });

  it('does not leak raw error messages from /api/check-users and reports via reportError', async () => {
    const dbError = new Error('password authentication failed for user postgres');
    mocks.cleanupExpiredSlackMessages.mockResolvedValueOnce(0);
    mocks.seedSlackUsers.mockRejectedValueOnce(dbError);

    const response = await checkUsersRoute(
      new NextRequest('https://work.example/api/check-users', {
        headers: { authorization: 'Bearer cron-test-secret' },
      })
    );

    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body).toEqual({ error: 'Slack sync failed' });
    expect(JSON.stringify(body)).not.toContain('postgres');
    expect(mocks.reportError).toHaveBeenCalledExactlyOnceWith(dbError, {
      event: 'check_users',
      route: '/api/check-users',
      outcome: 'failed',
    });
  });

  it('reports /api/check-users counts without logging user details', async () => {
    mocks.cleanupExpiredSlackMessages.mockResolvedValueOnce(1);
    mocks.seedSlackUsers.mockResolvedValueOnce({
      synced: ['u1', 'u2'],
      skipped: [{ id: 'U3', reason: 'duplicate email' }],
    });

    const response = await checkUsersRoute(
      new NextRequest('https://work.example/api/check-users', {
        headers: { authorization: 'Bearer cron-test-secret' },
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.reportEvent).toHaveBeenCalledExactlyOnceWith('check_users', {
      route: '/api/check-users',
      outcome: 'ok',
      expiredCount: 1,
      syncedCount: 2,
      skippedCount: 1,
    });
  });
});
