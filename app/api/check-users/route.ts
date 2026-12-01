import { NextRequest, NextResponse } from 'next/server';
import { seedSlackUsers } from '@/scripts/seed';
import { cleanupExpiredSlackMessages } from '@/lib/slack/inbox';
import { hasExactCronAuthorization } from '@/lib/auth/cron';
import { reportError, reportEvent } from '@/lib/observability';

export async function GET(request: NextRequest) {
  if (!hasExactCronAuthorization(request))
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const expiredCount = await cleanupExpiredSlackMessages();
    const result = await seedSlackUsers();
    reportEvent('check_users', {
      route: '/api/check-users',
      outcome: 'ok',
      expiredCount,
      syncedCount: result.synced.length,
      skippedCount: result.skipped.length,
    });
    return NextResponse.json(result);
  } catch (error) {
    reportError(error, { event: 'check_users', route: '/api/check-users', outcome: 'failed' });
    return NextResponse.json({ error: 'Slack sync failed' }, { status: 502 });
  }
}
