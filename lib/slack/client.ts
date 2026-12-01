import { assertManualStatusWritesEnabled } from './import-mode';
export type SlackProfile = {
  email?: string;
  email_verified?: boolean;
  real_name?: string;
  display_name?: string;
  first_name?: string;
  last_name?: string;
  title?: string;
  phone?: string;
  image_512?: string;
};
export type SlackUser = {
  id: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_invited_user?: boolean;
  real_name?: string;
  profile?: SlackProfile;
};

export class SlackApiError extends Error {
  constructor(
    message: string,
    readonly errorCode?: string,
    readonly status?: number
  ) {
    super(message);
    this.name = 'SlackApiError';
  }
}
export class SlackRateLimitError extends SlackApiError {
  constructor(
    readonly retryAfter: number,
    status = 429
  ) {
    super(`Slack API rate limit exceeded; retry after ${retryAfter}s`, 'ratelimited', status);
    this.name = 'SlackRateLimitError';
  }
}
function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required Slack configuration: ${name}`);
  return value;
}
export function getSlackTeamId(): string {
  return requiredEnv('SLACK_TEAM_ID');
}
function getBotToken(): string {
  return requiredEnv('SLACK_BOT_TOKEN');
}

async function slackRequest<T>(method: string, params: Record<string, string> = {}): Promise<T> {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getBotToken()}`,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('retry-after') ?? '60');
    throw new SlackRateLimitError(Number.isFinite(retryAfter) ? retryAfter : 60);
  }
  const body = (await response.json()) as T & { ok?: boolean; error?: string };
  if (!response.ok || body.ok !== true)
    throw new SlackApiError(
      `Slack ${method} failed: ${body.error ?? response.statusText}`,
      body.error,
      response.status
    );
  return body;
}
export async function validateSlackBotTeam(): Promise<{ teamId: string; userId: string }> {
  const expected = getSlackTeamId();
  const result = await slackRequest<{ ok: true; team_id: string; user_id: string }>('auth.test');
  if (result.team_id !== expected)
    throw new SlackApiError('Slack bot token belongs to a different workspace', 'wrong_team');
  return { teamId: result.team_id, userId: result.user_id };
}
export async function listSlackUsers(): Promise<SlackUser[]> {
  const users: SlackUser[] = [];
  let cursor = '';
  const seen = new Set<string>();
  do {
    if (seen.has(cursor))
      throw new SlackApiError(
        'Slack users.list returned a repeated pagination cursor',
        'pagination_loop'
      );
    seen.add(cursor);
    const result = await slackRequest<{
      members: SlackUser[];
      response_metadata?: { next_cursor?: string };
    }>('users.list', { limit: '200', ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(result.members)) throw new SlackApiError('Invalid Slack directory response');
    users.push(...result.members);
    cursor = result.response_metadata?.next_cursor?.trim() ?? '';
  } while (cursor);
  return users;
}

export function isActiveSlackMember(user: SlackUser) {
  return (
    user.team_id === getSlackTeamId() &&
    !user.deleted &&
    !user.is_bot &&
    !user.is_restricted &&
    !user.is_ultra_restricted &&
    !user.is_invited_user &&
    user.id !== 'USLACKBOT'
  );
}
export async function getSlackUser(userId: string) {
  const result = await slackRequest<{ user: SlackUser }>('users.info', { user: userId });
  if (!result.user || result.user.id !== userId)
    throw new SlackApiError('Invalid Slack user response');
  return result.user;
}
export async function getSlackPermalink(channel: string, ts: string) {
  const result = await slackRequest<{ permalink: string }>('chat.getPermalink', {
    channel,
    message_ts: ts,
  });
  const url = new URL(result.permalink);
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.slack.com') ||
    url.username ||
    url.password ||
    url.port
  )
    throw new SlackApiError('Invalid Slack permalink');
  return url.toString();
}

export type SlackMessageMetadata = {
  event_type: string;
  event_payload: Record<string, string | number | boolean>;
};

/**
 * Post a bot message under a person's name and photo (needs chat:write and
 * chat:write.customize). Slack still labels it as coming from the app; it is never sent as the
 * person, and Slack import ignores it because it carries a bot_id.
 */
export async function postSlackMessage(input: {
  channel: string;
  text: string;
  username: string;
  iconUrl?: string | null;
  metadata?: SlackMessageMetadata;
}): Promise<{ channel: string; ts: string }> {
  assertManualStatusWritesEnabled();
  const result = await slackRequest<{ channel: string; ts: string }>('chat.postMessage', {
    channel: input.channel,
    text: input.text,
    username: input.username,
    ...(input.iconUrl ? { icon_url: input.iconUrl } : {}),
    ...(input.metadata ? { metadata: JSON.stringify(input.metadata) } : {}),
    unfurl_links: 'false',
    unfurl_media: 'false',
  });
  if (typeof result.ts !== 'string' || typeof result.channel !== 'string')
    throw new SlackApiError('Invalid Slack chat.postMessage response');
  return { channel: result.channel, ts: result.ts };
}

/** Replace the text of a message the bot posted. */
export async function updateSlackMessage(input: { channel: string; ts: string; text: string }) {
  assertManualStatusWritesEnabled();
  await slackRequest('chat.update', { channel: input.channel, ts: input.ts, text: input.text });
}

type SlackHistoryMessage = {
  ts?: string;
  text?: string;
  bot_id?: string;
  subtype?: string;
  metadata?: {
    event_type?: string;
    event_payload?: Record<string, unknown>;
  };
};

const MAX_HISTORY_PAGES = 20;

/**
 * Search channel history from `oldest` forward for a bot message carrying matching metadata.
 * Requires `channels:history` (or `groups:history` for a private channel) and uses
 * `include_all_metadata=true`. Throws if history is truncated or exceeds the page cap so callers
 * never mistake an incomplete scan for a confirmed absence.
 */
export async function findSlackMessageByMetadata(input: {
  channel: string;
  oldest: Date;
  eventType: string;
  match: (payload: Record<string, unknown>) => boolean;
}): Promise<{ channel: string; ts: string; text?: string } | null> {
  const oldest = String(Math.max(0, Math.floor(input.oldest.getTime() / 1000)));
  let cursor = '';
  const seen = new Set<string>();
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    if (seen.has(cursor))
      throw new SlackApiError(
        'Slack conversations.history returned a repeated pagination cursor',
        'pagination_loop'
      );
    seen.add(cursor);
    const result = await slackRequest<{
      messages?: SlackHistoryMessage[];
      has_more?: boolean;
      response_metadata?: { next_cursor?: string };
    }>('conversations.history', {
      channel: input.channel,
      oldest,
      inclusive: 'true',
      include_all_metadata: 'true',
      limit: '200',
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(result.messages))
      throw new SlackApiError('Invalid Slack conversations.history response');
    for (const message of result.messages) {
      if (typeof message.ts !== 'string' || (!message.bot_id && message.subtype !== 'bot_message'))
        continue;
      if (
        message.metadata?.event_type === input.eventType &&
        message.metadata.event_payload &&
        typeof message.metadata.event_payload === 'object' &&
        input.match(message.metadata.event_payload)
      ) {
        return {
          channel: input.channel,
          ts: message.ts,
          ...(typeof message.text === 'string' ? { text: message.text } : {}),
        };
      }
    }
    const nextCursor = result.response_metadata?.next_cursor?.trim() ?? '';
    if (!result.has_more) return null;
    if (!nextCursor)
      throw new SlackApiError(
        'Slack conversations.history response was truncated',
        'history_truncated'
      );
    cursor = nextCursor;
  }
  throw new SlackApiError(
    'Slack conversations.history exceeded page limit while reconciling message',
    'history_page_limit'
  );
}
