import * as Sentry from '@sentry/nextjs';

export type LogLevel = 'info' | 'warn' | 'error';

export type ErrorReportContext = {
  event?: string;
  route?: string;
  outcome?: string;
  reason?: string;
  messageKey?: string;
  revision?: string;
  [key: string]: unknown;
};

export type ReportEventOptions = {
  level?: LogLevel;
  /** Defaults to true for warn/error and false for info; always ignored when SENTRY_DSN is unset. */
  sendToSentry?: boolean;
};

export type SafeErrorInfo = {
  name: string;
  code?: string;
  status?: number;
  retryAfter?: number;
};

const SENSITIVE_EXACT_KEYS = new Set([
  'text',
  'reviewtext',
  'review_text',
  'details',
  'comment',
  'messagetext',
  'message_text',
  'postedtext',
  'posted_text',
  'body',
  'raw',
  'rawbody',
  'raw_body',
  'payload',
  'prompt',
  'note',
  'email',
  'phone',
  'mobilephone',
  'mobile_phone',
  'firstname',
  'first_name',
  'lastname',
  'last_name',
  'fullname',
  'full_name',
  'key',
  'cookie',
  'cookies',
  'authorization',
  'signature',
]);

const SENSITIVE_KEY_PATTERN =
  /(secret|token|password|passwd|authorization|cookie|dsn|signature|credential|apikey|api_key|private_?key|access_?key|database_?url|connection_?string|bearer)/i;

const SAFE_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_STRING_LENGTH = 512;

export function isSentryEnabled(): boolean {
  return Boolean(process.env.SENTRY_DSN?.trim());
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_EXACT_KEYS.has(lower) || SENSITIVE_KEY_PATTERN.test(lower);
}

/** Redact credential-shaped tokens and URLs from strings before logging or sending to Sentry. */
export function scrubString(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:xox[baprs]|xapp)-[A-Za-z0-9-]+/g, '[REDACTED_SLACK_TOKEN]')
    .replace(/\b(?:sk|vck)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(postgres(?:ql)?|https?):\/\/[^@\s]+@/gi, '$1://[REDACTED]@')
    .replace(/\b(secret|token|password|passwd|api_?key|dsn)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, MAX_STRING_LENGTH);
}

function scrubValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return scrubString(value);
  if (value instanceof Date) return value.toISOString();
  if (depth <= 0 || typeof value !== 'object') return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => scrubValue(item, depth - 1, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    if (isSensitiveKey(key)) continue;
    result[key] = scrubValue(entry, depth - 1, seen);
  }
  return result;
}

export function scrubRecord(data: Record<string, unknown>): Record<string, unknown> {
  return scrubValue(data, 4, new WeakSet()) as Record<string, unknown>;
}

/** Extract only safe diagnostic metadata from an error; never expose raw exception bodies. */
export function extractSafeErrorInfo(error: unknown): SafeErrorInfo {
  const info: SafeErrorInfo = {
    name: error instanceof Error ? error.name || 'Error' : typeof error,
  };
  if (error && typeof error === 'object') {
    const candidate = error as Record<string, unknown>;
    const rawCode =
      typeof candidate.errorCode === 'string'
        ? candidate.errorCode
        : typeof candidate.code === 'string'
          ? candidate.code
          : undefined;
    if (rawCode && SAFE_CODE_PATTERN.test(rawCode)) {
      info.code = rawCode;
    }
    const rawStatus =
      typeof candidate.status === 'number'
        ? candidate.status
        : typeof candidate.statusCode === 'number'
          ? candidate.statusCode
          : undefined;
    if (rawStatus !== undefined && Number.isFinite(rawStatus)) {
      info.status = rawStatus;
    }
    if (typeof candidate.retryAfter === 'number' && Number.isFinite(candidate.retryAfter)) {
      info.retryAfter = candidate.retryAfter;
    }
  }
  return info;
}

function buildSafeSentryError(
  error: unknown,
  info: SafeErrorInfo,
  context: Record<string, unknown>
) {
  const parts = [
    typeof context.event === 'string' ? context.event : null,
    typeof context.outcome === 'string' ? context.outcome : null,
    typeof context.reason === 'string' ? context.reason : null,
    info.code ? `${info.name} (${info.code})` : info.name,
  ].filter(Boolean);
  const summary = parts.join(': ') || info.name;
  const safeError = new Error(summary);
  safeError.name = info.name;

  if (error instanceof Error && error.stack) {
    const frames = error.stack
      .split('\n')
      .filter((line) => /^\s+at\s/.test(line))
      .map((line) => scrubString(line));
    if (frames.length > 0) {
      safeError.stack = `${safeError.name}: ${safeError.message}\n${frames.join('\n')}`;
    }
  }
  return safeError;
}

function setScopeTags(
  scope: Sentry.Scope,
  data: Record<string, unknown>,
  errorInfo?: SafeErrorInfo
) {
  scope.setTag('observability', 'seam');
  for (const tag of ['event', 'route', 'outcome', 'reason'] as const) {
    const value = data[tag];
    if (typeof value === 'string' && value.length > 0) {
      scope.setTag(tag, value);
    }
  }
  if (errorInfo?.code) {
    scope.setTag('errorCode', errorInfo.code);
  }
}

/**
 * Emit a structured JSON event log, and forward warning/error events to Sentry when SENTRY_DSN is set.
 * Sensitive keys (secrets, credentials, message text, PII) are stripped before emitting.
 */
export function reportEvent(
  name: string,
  data: Record<string, unknown> = {},
  options: ReportEventOptions = {}
): void {
  const level: LogLevel = options.level ?? 'info';
  const scrubbed = scrubRecord(data);
  const record = {
    level,
    timestamp: new Date().toISOString(),
    event: name,
    ...scrubbed,
  };
  const serialized = JSON.stringify(record);
  if (level === 'error') console.error(serialized);
  else if (level === 'warn') console.warn(serialized);
  else console.info(serialized);

  const forward = options.sendToSentry ?? (level === 'warn' || level === 'error');
  if (!forward || !isSentryEnabled()) return;

  try {
    Sentry.withScope((scope) => {
      const sentryLevel = level === 'warn' ? 'warning' : level;
      scope.setLevel(sentryLevel);
      scope.setTag('event', name);
      setScopeTags(scope, scrubbed);
      scope.setExtras(scrubbed);
      Sentry.captureMessage(name, sentryLevel);
    });
  } catch {
    // Observability must never break application control flow.
  }
}

/**
 * Emit a structured JSON error log and forward a scrubbed exception to Sentry when SENTRY_DSN is set.
 * Raw exception messages and sensitive context fields (secrets, Slack message text) are never emitted.
 */
export function reportError(error: unknown, context: ErrorReportContext = {}): void {
  const safeError = extractSafeErrorInfo(error);
  const scrubbed = scrubRecord(context);
  const record = {
    level: 'error' as const,
    timestamp: new Date().toISOString(),
    ...scrubbed,
    error: safeError,
  };
  console.error(JSON.stringify(record));

  if (!isSentryEnabled()) return;

  try {
    Sentry.withScope((scope) => {
      scope.setLevel('error');
      setScopeTags(scope, scrubbed, safeError);
      scope.setExtras({ ...scrubbed, error: safeError });
      Sentry.captureException(buildSafeSentryError(error, safeError, scrubbed));
    });
  } catch {
    // Observability must never break application control flow.
  }
}

/** Defense-in-depth scrubbing hook for Sentry's automatic instrumentation (`beforeSend`). */
export function scrubSentryEvent<T extends Sentry.ErrorEvent>(event: T): T {
  const fromSeam = event.tags?.observability === 'seam';
  const next = { ...event };
  if (next.user) {
    delete next.user;
  }
  if (next.breadcrumbs) {
    delete next.breadcrumbs;
  }
  if (next.request) {
    const headers = next.request.headers
      ? Object.fromEntries(
          Object.entries(next.request.headers).filter(([key]) => !isSensitiveKey(key))
        )
      : undefined;
    next.request = {
      ...next.request,
      headers,
      data: undefined,
      cookies: undefined,
    };
  }
  if (next.extra) {
    next.extra = scrubRecord(next.extra);
  }
  if (typeof next.message === 'string') {
    next.message = fromSeam ? scrubString(next.message) : '[REDACTED]';
  }
  if (next.exception?.values) {
    next.exception = {
      ...next.exception,
      values: next.exception.values.map((value) => ({
        ...value,
        // Uncaught exceptions (e.g. from onRequestError) may contain Slack text or provider
        // bodies in their raw message; replace them with safe error type metadata only.
        value: fromSeam
          ? typeof value.value === 'string'
            ? scrubString(value.value)
            : value.value
          : value.type || 'Error',
      })),
    };
  }
  return next;
}
