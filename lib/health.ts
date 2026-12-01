import { and, eq, gte, isNotNull, lt, lte, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import { slackMessages, statusEchoes } from '@/db/schema';
import { reportEvent } from '@/lib/observability';
import { copenhagenDate } from '@/lib/status/active';
import { echoDueAt } from '@/lib/status/echo';

/** Pending inbox rows older than this are considered stuck. */
export const STALE_PENDING_AGE_MS = 10 * 60 * 1000;
/** Alert once at least this many pending inbox rows exceed STALE_PENDING_AGE_MS. */
export const STALE_PENDING_THRESHOLD = 1;

/** Grace period after an Echo's due instant (07:00 Copenhagen or same-day creation) before alerting. */
export const OVERDUE_ECHO_GRACE_MS = 15 * 60 * 1000;
/** Alert once at least this many Echoes remain unposted past their due time + grace period. */
export const OVERDUE_ECHO_THRESHOLD = 1;

/** Rolling window for detecting spikes in inbox messages moved to review. */
export const REVIEW_SPIKE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Alert once at least this many inbox rows were moved to review within REVIEW_SPIKE_WINDOW_MS. */
export const REVIEW_SPIKE_THRESHOLD = 10;

export type HealthAlertCode = 'stale_pending_inbox' | 'overdue_echoes' | 'review_spike';

export type HealthCounts = {
  stalePendingInbox: number;
  overdueEchoes: number;
  recentReviewRows: number;
};

export type HealthSnapshot = {
  status: 'ok' | 'degraded';
  checkedAt: string;
  counts: HealthCounts;
  thresholds: {
    stalePendingAgeMs: number;
    stalePendingCount: number;
    overdueEchoGraceMs: number;
    overdueEchoCount: number;
    reviewSpikeWindowMs: number;
    reviewSpikeCount: number;
  };
  alerts: HealthAlertCode[];
};

export function evaluateHealthAlerts(counts: HealthCounts): HealthAlertCode[] {
  const alerts: HealthAlertCode[] = [];
  if (counts.stalePendingInbox >= STALE_PENDING_THRESHOLD) alerts.push('stale_pending_inbox');
  if (counts.overdueEchoes >= OVERDUE_ECHO_THRESHOLD) alerts.push('overdue_echoes');
  if (counts.recentReviewRows >= REVIEW_SPIKE_THRESHOLD) alerts.push('review_spike');
  return alerts;
}

/** Collect lightweight aggregate counts for stuck inbox rows, overdue Echoes, and recent review spikes. */
export async function collectHealthSnapshot(now = new Date()): Promise<HealthSnapshot> {
  const stalePendingCutoff = new Date(now.getTime() - STALE_PENDING_AGE_MS);
  const reviewWindowStart = new Date(now.getTime() - REVIEW_SPIKE_WINDOW_MS);
  const today = copenhagenDate(now);
  const todayDueWithGrace = new Date(echoDueAt(today).getTime() + OVERDUE_ECHO_GRACE_MS);
  const createdBeforeGrace = new Date(now.getTime() - OVERDUE_ECHO_GRACE_MS);

  const overdueEchoCondition =
    now >= todayDueWithGrace
      ? or(
          lt(statusEchoes.postOn, today),
          and(eq(statusEchoes.postOn, today), lte(statusEchoes.createdAt, createdBeforeGrace))
        )
      : lt(statusEchoes.postOn, today);

  const [stalePendingResult, overdueEchoesResult, recentReviewResult] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(slackMessages)
      .where(
        and(eq(slackMessages.state, 'pending'), lte(slackMessages.receivedAt, stalePendingCutoff))
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(statusEchoes)
      .where(
        and(
          eq(statusEchoes.state, 'scheduled'),
          isNotNull(statusEchoes.statusId),
          overdueEchoCondition
        )
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(slackMessages)
      .where(
        and(eq(slackMessages.state, 'review'), gte(slackMessages.processedAt, reviewWindowStart))
      ),
  ]);

  const counts: HealthCounts = {
    stalePendingInbox: stalePendingResult[0]?.count ?? 0,
    overdueEchoes: overdueEchoesResult[0]?.count ?? 0,
    recentReviewRows: recentReviewResult[0]?.count ?? 0,
  };
  const alerts = evaluateHealthAlerts(counts);

  return {
    status: alerts.length > 0 ? 'degraded' : 'ok',
    checkedAt: now.toISOString(),
    counts,
    thresholds: {
      stalePendingAgeMs: STALE_PENDING_AGE_MS,
      stalePendingCount: STALE_PENDING_THRESHOLD,
      overdueEchoGraceMs: OVERDUE_ECHO_GRACE_MS,
      overdueEchoCount: OVERDUE_ECHO_THRESHOLD,
      reviewSpikeWindowMs: REVIEW_SPIKE_WINDOW_MS,
      reviewSpikeCount: REVIEW_SPIKE_THRESHOLD,
    },
    alerts,
  };
}

/** Run the health check and emit structured observability events (and a Sentry warning when degraded). */
export async function runHealthCheck(
  options: { now?: Date; source?: string } = {}
): Promise<HealthSnapshot> {
  const snapshot = await collectHealthSnapshot(options.now ?? new Date());
  const payload = {
    ...(options.source ? { source: options.source } : {}),
    status: snapshot.status,
    ...snapshot.counts,
    ...(snapshot.alerts.length > 0 ? { alerts: snapshot.alerts } : {}),
  };

  if (snapshot.alerts.length > 0) {
    reportEvent('health_degraded', payload, { level: 'warn' });
  } else {
    reportEvent('health_check', payload, { level: 'info' });
  }
  return snapshot;
}
