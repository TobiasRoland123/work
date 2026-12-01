import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sentryMocks = vi.hoisted(() => {
  const scope = {
    setLevel: vi.fn(),
    setTag: vi.fn(),
    setExtras: vi.fn(),
  };
  return {
    scope,
    withScope: vi.fn((cb: (s: typeof scope) => void) => cb(scope)),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    captureRequestError: vi.fn(),
    init: vi.fn(),
  };
});

vi.mock('@sentry/nextjs', () => ({
  withScope: sentryMocks.withScope,
  captureException: sentryMocks.captureException,
  captureMessage: sentryMocks.captureMessage,
  captureRequestError: sentryMocks.captureRequestError,
  init: sentryMocks.init,
}));

import {
  isSentryEnabled,
  reportError,
  reportEvent,
  scrubRecord,
  scrubSentryEvent,
  scrubString,
} from '@/lib/observability';
import { onRequestError, register } from '@/instrumentation';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('SENTRY_DSN', '');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('observability reporting seam', () => {
  it('is a no-op on Sentry when SENTRY_DSN is unset or blank', () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoLog = vi.spyOn(console, 'info').mockImplementation(() => {});

    expect(isSentryEnabled()).toBe(false);

    reportError(new Error('raw db password=hunter2'), {
      event: 'check_users',
      route: '/api/check-users',
      outcome: 'failed',
    });
    reportEvent('health_degraded', { stalePendingInbox: 2 }, { level: 'warn' });
    reportEvent('slack_intake', { outcome: 'queued', messageKey: 'T:C:1.000001' });

    expect(sentryMocks.withScope).not.toHaveBeenCalled();
    expect(sentryMocks.captureException).not.toHaveBeenCalled();
    expect(sentryMocks.captureMessage).not.toHaveBeenCalled();

    expect(errorLog).toHaveBeenCalledOnce();
    expect(warnLog).toHaveBeenCalledOnce();
    expect(infoLog).toHaveBeenCalledOnce();

    const parsedError = JSON.parse(String(errorLog.mock.calls[0][0]));
    expect(parsedError).toMatchObject({
      level: 'error',
      event: 'check_users',
      route: '/api/check-users',
      outcome: 'failed',
      error: { name: 'Error' },
    });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('hunter2');
  });

  it('scrubs message text, PII, and secrets while keeping IDs, outcomes, and counts', () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('SENTRY_DSN', 'https://public@sentry.example.com/42');

    const err = Object.assign(
      new Error('Working from home because of dentist; token xoxb-123456-secret Bearer my-jwt'),
      { errorCode: 'missing_scope', status: 403 }
    );

    reportError(err, {
      event: 'slack_inbox_gave_up',
      route: '/api/slack/process',
      outcome: 'review',
      reason: 'extraction_failed',
      messageKey: 'T123:C456:1788766200.000001',
      revision: '1788766200.000001',
      attempt: 5,
      text: 'Working from home because of dentist',
      reviewText: 'Private note',
      details: 'Dentist appointment',
      token: 'xoxb-123456-secret',
      authorization: 'Bearer top-secret',
      databaseUrl: 'postgresql://user:pass@db.example.com/work',
      email: 'alice@example.com',
      note: 'Bearer inline-token',
      safeUrl: 'postgresql://user:pass@db.example.com/work',
    });

    const logged = JSON.parse(String(errorLog.mock.calls[0][0]));
    expect(logged).toMatchObject({
      level: 'error',
      event: 'slack_inbox_gave_up',
      route: '/api/slack/process',
      outcome: 'review',
      reason: 'extraction_failed',
      messageKey: 'T123:C456:1788766200.000001',
      revision: '1788766200.000001',
      attempt: 5,
      safeUrl: 'postgresql://[REDACTED]@db.example.com/work',
      error: { name: 'Error', code: 'missing_scope', status: 403 },
    });
    expect(logged.text).toBeUndefined();
    expect(logged.reviewText).toBeUndefined();
    expect(logged.details).toBeUndefined();
    expect(logged.token).toBeUndefined();
    expect(logged.authorization).toBeUndefined();
    expect(logged.databaseUrl).toBeUndefined();
    expect(logged.email).toBeUndefined();

    const serializedLog = JSON.stringify(logged);
    for (const leaked of [
      'dentist',
      'Private note',
      'xoxb-123456-secret',
      'top-secret',
      'user:pass',
      'alice@example.com',
      'my-jwt',
    ]) {
      expect(serializedLog).not.toContain(leaked);
    }

    expect(sentryMocks.captureException).toHaveBeenCalledOnce();
    const capturedError = sentryMocks.captureException.mock.calls[0][0] as Error;
    expect(capturedError.message).not.toContain('dentist');
    expect(capturedError.message).not.toContain('xoxb-123456-secret');
    expect(capturedError.message).toContain('missing_scope');
    expect(sentryMocks.scope.setTag).toHaveBeenCalledWith('event', 'slack_inbox_gave_up');
    expect(sentryMocks.scope.setTag).toHaveBeenCalledWith('errorCode', 'missing_scope');
    const extras = sentryMocks.scope.setExtras.mock.calls[0][0] as Record<string, unknown>;
    expect(extras.messageKey).toBe('T123:C456:1788766200.000001');
    expect(extras.text).toBeUndefined();
    expect(extras.token).toBeUndefined();
  });

  it('forwards warn/error events to Sentry only when SENTRY_DSN is set and skips info events', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('SENTRY_DSN', 'https://public@sentry.example.com/42');

    reportEvent('slack_inbox_sweep', { applied: 2, review: 0 });
    expect(sentryMocks.captureMessage).not.toHaveBeenCalled();

    reportEvent('slack_processing', { outcome: 'retry' }, { level: 'warn', sendToSentry: false });
    expect(sentryMocks.captureMessage).not.toHaveBeenCalled();

    reportEvent('health_degraded', { stalePendingInbox: 3 }, { level: 'warn' });
    expect(sentryMocks.captureMessage).toHaveBeenCalledExactlyOnceWith(
      'health_degraded',
      'warning'
    );
  });

  it('scrubs secrets from strings, nested records, and Sentry beforeSend events', () => {
    expect(scrubString('Bearer abc.def.ghi xoxb-123-456 sk-abcdefghij1234')).toBe(
      'Bearer [REDACTED] [REDACTED_SLACK_TOKEN] [REDACTED_API_KEY]'
    );
    expect(
      scrubRecord({
        messageKey: 'T:C:1.000001',
        nested: { text: 'secret message', count: 4, apiKey: 'sk-1234567890' },
      })
    ).toEqual({
      messageKey: 'T:C:1.000001',
      nested: { count: 4 },
    });

    const scrubbed = scrubSentryEvent({
      type: undefined,
      user: { email: 'alice@example.com' },
      breadcrumbs: [{ message: 'Working from home with sick child' }],
      message: 'Uncaught error mentioning private Slack message',
      request: {
        headers: {
          authorization: 'Bearer secret-token',
          'x-slack-signature': 'v0=abc',
          'content-type': 'application/json',
        },
        data: { text: 'private message' },
        cookies: { session: 'abc' },
      },
      extra: { text: 'private message', messageKey: 'T:C:1.0' },
      exception: {
        values: [
          {
            type: 'DatabaseError',
            value: 'postgres://admin:pw@host/db failed on "Working from home today"',
          },
        ],
      },
    });
    expect(scrubbed.user).toBeUndefined();
    expect(scrubbed.breadcrumbs).toBeUndefined();
    expect(scrubbed.request?.data).toBeUndefined();
    expect(scrubbed.request?.cookies).toBeUndefined();
    expect(scrubbed.request?.headers).toEqual({ 'content-type': 'application/json' });
    expect(scrubbed.extra).toEqual({ messageKey: 'T:C:1.0' });
    expect(scrubbed.message).toBe('[REDACTED]');
    expect(scrubbed.exception?.values?.[0].value).toBe('DatabaseError');

    const seamEvent = scrubSentryEvent({
      type: undefined,
      tags: { observability: 'seam', event: 'echo_job' },
      message: 'echo_job',
      exception: {
        values: [{ type: 'SlackApiError', value: 'echo_job: failed: SlackApiError (missing_scope)' }],
      },
    });
    expect(seamEvent.message).toBe('echo_job');
    expect(seamEvent.exception?.values?.[0].value).toBe(
      'echo_job: failed: SlackApiError (missing_scope)'
    );
  });

  it('keeps instrumentation hooks idle without SENTRY_DSN and active with SENTRY_DSN', async () => {
    await register();
    expect(sentryMocks.init).not.toHaveBeenCalled();

    onRequestError(
      new Error('boom'),
      { path: '/api/echoes', method: 'GET', headers: {} },
      { routerKind: 'App Router', routePath: '/api/echoes', routeType: 'route' }
    );
    expect(sentryMocks.captureRequestError).not.toHaveBeenCalled();

    vi.stubEnv('SENTRY_DSN', 'https://public@sentry.example.com/42');
    onRequestError(
      new Error('boom'),
      { path: '/api/echoes', method: 'GET', headers: {} },
      { routerKind: 'App Router', routePath: '/api/echoes', routeType: 'route' }
    );
    expect(sentryMocks.captureRequestError).toHaveBeenCalledOnce();
  });
});
