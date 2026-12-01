import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { send } from '@vercel/queue';
import { publishSlackMessage } from '@/lib/slack/queue';
import { processQueuedSlackMessage, SlackMessagePendingError } from '@/lib/slack/inbox';

const callbacks = vi.hoisted(() => ({
  handler: undefined as undefined | ((message: unknown) => Promise<void>),
  retry: undefined as undefined | ((error: unknown) => { afterSeconds: number }),
}));
vi.mock('@vercel/queue', () => ({
  send: vi.fn(),
  handleCallback: vi.fn((handler, options) => {
    callbacks.handler = handler;
    callbacks.retry = options.retry;
    return vi.fn();
  }),
}));
vi.mock('@/lib/slack/inbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/slack/inbox')>()),
  processQueuedSlackMessage: vi.fn(),
}));
import '@/app/api/queues/slack-status/route';

const job = { messageKey: 'TTEST:CTEST:1788766200.000001', revision: '1788766200.000001' };
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('Slack queue publication', () => {
  it('publishes references only and deduplicates per message revision', async () => {
    await publishSlackMessage(job);
    await publishSlackMessage(job);
    await publishSlackMessage({ ...job, revision: '1788766500.000001' });
    await publishSlackMessage({ ...job, messageKey: 'TTEST:COTHER:1788766200.000001' });
    const calls = vi.mocked(send).mock.calls;
    expect(send).toHaveBeenCalledTimes(4);
    expect(calls[0]).toEqual([
      'slack-status',
      job,
      { retentionSeconds: 86400, idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
    expect(calls[0][2]?.idempotencyKey).toBe(calls[1][2]?.idempotencyKey);
    expect(calls[0][2]?.idempotencyKey).not.toBe(calls[2][2]?.idempotencyKey);
    expect(calls[0][2]?.idempotencyKey).not.toBe(calls[3][2]?.idempotencyKey);
  });
  it('propagates publication failure so Slack delivery can retry', async () => {
    vi.mocked(send).mockRejectedValueOnce(new Error('queue offline'));
    await expect(publishSlackMessage(job)).rejects.toThrow('queue offline');
  });
  it('refuses unexpected data such as raw message text', async () => {
    await expect(publishSlackMessage({ ...job, text: 'private' } as typeof job)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('Slack queue consumer', () => {
  it('processes the referenced revision and permits acknowledgement on completion', async () => {
    await expect(callbacks.handler!(job)).resolves.toBeUndefined();
    expect(processQueuedSlackMessage).toHaveBeenCalledExactlyOnceWith(job.messageKey, job.revision);
  });
  it('reschedules pending jobs using the database backoff instead of acknowledging', async () => {
    const pending = new SlackMessagePendingError(117);
    vi.mocked(processQueuedSlackMessage).mockRejectedValueOnce(pending);
    await expect(callbacks.handler!(job)).rejects.toBe(pending);
    expect(callbacks.retry!(pending)).toEqual({ afterSeconds: 117 });
  });
  it('retries unexpected failures without leaking provider or database errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(processQueuedSlackMessage).mockRejectedValueOnce(
      new Error('secret database credentials')
    );
    await expect(callbacks.handler!(job)).rejects.toThrow('Slack queue processing failed');
    expect(callbacks.retry!(new Error('failure'))).toEqual({ afterSeconds: 60 });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret database credentials');
  });
  it('acknowledges malformed jobs without processing or logging their contents', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(callbacks.handler!({ text: 'private' })).resolves.toBeUndefined();
    expect(processQueuedSlackMessage).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
      level: 'error',
      event: 'slack_queue',
      route: '/api/queues/slack-status',
      outcome: 'invalid_job',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });
  it('registers a private queue trigger and schedules a bounded working-hours inbox sweeper', () => {
    const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
    expect(config.functions['app/api/queues/slack-status/route.ts'].experimentalTriggers).toEqual([
      { type: 'queue/v2beta', topic: 'slack-status', retryAfterSeconds: 60 },
    ]);
    expect(config.crons).toContainEqual({ path: '/api/check-users', schedule: '0 0 * * *' });
    const slackCrons: { path: string; schedule: string }[] = config.crons.filter(
      (cron: { path: string }) => cron.path.startsWith('/api/slack')
    );
    expect(slackCrons).toHaveLength(56);
    expect(config.crons.length).toBeLessThanOrEqual(100);
    for (const cron of slackCrons) {
      expect(cron.path).toBe('/api/slack/process');
      // Each entry runs once per weekday (Vercel Hobby compatible), every 15m across 05:00-18:45 UTC.
      expect(cron.schedule).toMatch(/^(0|15|30|45) ([5-9]|1[0-8]) \* \* 1-5$/);
    }
  });
});

describe('Slack queue payload bounds', () => {
  it.each([
    null,
    {},
    { ...job, messageKey: '' },
    { ...job, messageKey: 'x'.repeat(257) },
    { ...job, revision: '1788766200' },
    { ...job, revision: '1788766200.1' },
    { ...job, revision: '1788766200.000001extra' },
    { ...job, text: 'private' },
  ])('refuses malformed publication and acknowledges malformed consumption %#', async (payload) => {
    await expect(publishSlackMessage(payload as typeof job)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(callbacks.handler!(payload)).resolves.toBeUndefined();
    expect(processQueuedSlackMessage).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
      level: 'error',
      event: 'slack_queue',
      outcome: 'invalid_job',
    });
  });
  it('allows the maximum reference length without copying unknown data', async () => {
    const boundary = { ...job, messageKey: 'x'.repeat(256) };
    await publishSlackMessage(boundary);
    expect(vi.mocked(send).mock.calls[0][1]).toEqual(boundary);
  });
});
