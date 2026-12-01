import { NextResponse } from 'next/server';
import { hasExactCronAuthorization } from '@/lib/auth/cron';
import { runHealthCheck } from '@/lib/health';
import { reportError, reportEvent } from '@/lib/observability';
import { processSlackInbox, SWEEPER_BATCH_SIZE, SWEEPER_TIME_BUDGET_MS } from '@/lib/slack/inbox';

export const runtime = 'nodejs';
export const maxDuration = 60;

// Scheduled sweeper (vercel.json) and manual diagnostic fallback for stuck pending inbox rows.
export async function GET(request: Request) {
  if (!hasExactCronAuthorization(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const counts = await processSlackInbox(SWEEPER_BATCH_SIZE, undefined, undefined, {
      timeBudgetMs: SWEEPER_TIME_BUDGET_MS,
    });
    reportEvent('slack_inbox_sweep', {
      route: '/api/slack/process',
      outcome: 'ok',
      ...counts,
    });
    try {
      await runHealthCheck({ source: '/api/slack/process' });
    } catch (healthError) {
      reportError(healthError, {
        event: 'health_check',
        route: '/api/slack/process',
        outcome: 'failed',
      });
    }
    return NextResponse.json(counts);
  } catch (error) {
    reportError(error, {
      event: 'slack_inbox_sweep',
      route: '/api/slack/process',
      outcome: 'failed',
    });
    return NextResponse.json({ error: 'Slack queue processing failed' }, { status: 503 });
  }
}
