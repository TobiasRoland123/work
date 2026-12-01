import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  selectResults: [] as { count: number }[][],
  selectCalls: [] as unknown[],
  reportEvent: vi.fn(),
  reportError: vi.fn(),
}));

vi.mock('@/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((condition: unknown) => {
          mocks.selectCalls.push(condition);
          return Promise.resolve(mocks.selectResults.shift() ?? [{ count: 0 }]);
        }),
      })),
    })),
  },
}));

vi.mock('@/lib/observability', () => ({
  reportEvent: mocks.reportEvent,
  reportError: mocks.reportError,
}));

import {
  collectHealthSnapshot,
  evaluateHealthAlerts,
  OVERDUE_ECHO_THRESHOLD,
  REVIEW_SPIKE_THRESHOLD,
  runHealthCheck,
  STALE_PENDING_THRESHOLD,
} from '@/lib/health';
import { GET as healthRoute } from '@/app/api/health/route';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectResults.length = 0;
  mocks.selectCalls.length = 0;
  vi.stubEnv('CRON_SECRET', 'health-cron-secret');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('health signal evaluation and reporting', () => {
  it('flags each threshold independently using exported constants', () => {
    expect(
      evaluateHealthAlerts({ stalePendingInbox: 0, overdueEchoes: 0, recentReviewRows: 0 })
    ).toEqual([]);
    expect(
      evaluateHealthAlerts({
        stalePendingInbox: STALE_PENDING_THRESHOLD,
        overdueEchoes: 0,
        recentReviewRows: REVIEW_SPIKE_THRESHOLD - 1,
      })
    ).toEqual(['stale_pending_inbox']);
    expect(
      evaluateHealthAlerts({
        stalePendingInbox: 0,
        overdueEchoes: OVERDUE_ECHO_THRESHOLD,
        recentReviewRows: REVIEW_SPIKE_THRESHOLD,
      })
    ).toEqual(['overdue_echoes', 'review_spike']);
  });

  it('emits an info health_check event when all counts are healthy', async () => {
    mocks.selectResults.push([{ count: 0 }], [{ count: 0 }], [{ count: 2 }]);
    const now = new Date('2026-11-04T09:00:00Z');
    const snapshot = await runHealthCheck({ now, source: '/api/slack/process' });

    expect(snapshot.status).toBe('ok');
    expect(snapshot.alerts).toEqual([]);
    expect(snapshot.counts).toEqual({
      stalePendingInbox: 0,
      overdueEchoes: 0,
      recentReviewRows: 2,
    });
    expect(mocks.reportEvent).toHaveBeenCalledExactlyOnceWith(
      'health_check',
      {
        source: '/api/slack/process',
        status: 'ok',
        stalePendingInbox: 0,
        overdueEchoes: 0,
        recentReviewRows: 2,
      },
      { level: 'info' }
    );
  });

  it('emits a warn health_degraded event when any threshold is exceeded', async () => {
    mocks.selectResults.push([{ count: 2 }], [{ count: 1 }], [{ count: 12 }]);
    const now = new Date('2026-11-04T09:00:00Z');
    const snapshot = await runHealthCheck({ now, source: '/api/slack/process' });

    expect(snapshot.status).toBe('degraded');
    expect(snapshot.alerts).toEqual(['stale_pending_inbox', 'overdue_echoes', 'review_spike']);
    expect(mocks.reportEvent).toHaveBeenCalledExactlyOnceWith(
      'health_degraded',
      {
        source: '/api/slack/process',
        status: 'degraded',
        stalePendingInbox: 2,
        overdueEchoes: 1,
        recentReviewRows: 12,
        alerts: ['stale_pending_inbox', 'overdue_echoes', 'review_spike'],
      },
      { level: 'warn' }
    );
  });

  it('collects health snapshot cleanly both before and after 07:15 Copenhagen', async () => {
    mocks.selectResults.push([{ count: 0 }], [{ count: 0 }], [{ count: 0 }]);
    const beforeDue = await collectHealthSnapshot(new Date('2026-11-04T06:10:00Z')); // 07:10 CET
    expect(beforeDue.status).toBe('ok');

    mocks.selectResults.push([{ count: 0 }], [{ count: 1 }], [{ count: 0 }]);
    const afterDue = await collectHealthSnapshot(new Date('2026-11-04T06:20:00Z')); // 07:20 CET
    expect(afterDue.status).toBe('degraded');
    expect(afterDue.alerts).toEqual(['overdue_echoes']);
  });
});

describe('GET /api/health', () => {
  it.each([undefined, 'Bearer wrong', 'health-cron-secret'])(
    'rejects unauthorized request with %s',
    async (header) => {
      const response = await healthRoute(
        new Request('https://work.example/api/health', {
          headers: header ? { authorization: header } : {},
        })
      );
      expect(response.status).toBe(401);
      expect(mocks.selectCalls).toHaveLength(0);
    }
  );

  it('returns counts and no-store header for authorized CRON_SECRET requests', async () => {
    mocks.selectResults.push([{ count: 1 }], [{ count: 0 }], [{ count: 3 }]);
    const response = await healthRoute(
      new Request('https://work.example/api/health', {
        headers: { authorization: 'Bearer health-cron-secret' },
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      status: 'degraded',
      counts: { stalePendingInbox: 1, overdueEchoes: 0, recentReviewRows: 3 },
      alerts: ['stale_pending_inbox'],
    });
  });

  it('reports failures via reportError and hides internal errors', async () => {
    const { db } = await import('@/db');
    vi.mocked(db.select).mockImplementationOnce(() => {
      throw new Error('secret db url leaked');
    });
    const response = await healthRoute(
      new Request('https://work.example/api/health', {
        headers: { authorization: 'Bearer health-cron-secret' },
      })
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Health check failed' });
    expect(mocks.reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ event: 'health_check', route: '/api/health', outcome: 'failed' })
    );
  });
});
