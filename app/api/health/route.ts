import { NextResponse } from 'next/server';
import { hasExactCronAuthorization } from '@/lib/auth/cron';
import { runHealthCheck } from '@/lib/health';
import { reportError } from '@/lib/observability';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!hasExactCronAuthorization(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const snapshot = await runHealthCheck({ source: '/api/health' });
    return NextResponse.json(snapshot, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    reportError(error, { event: 'health_check', route: '/api/health', outcome: 'failed' });
    return NextResponse.json({ error: 'Health check failed' }, { status: 503 });
  }
}
