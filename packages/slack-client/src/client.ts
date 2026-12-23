/**
 * A thin Slack Web API client (ADR 0008). HTTP is injected as `fetch` so handlers and the worker
 * test with fakes — no network. Rate limiting (`429` + `Retry-After`) and channel-membership
 * errors are surfaced as typed errors so callers can requeue or prompt for an invite (REVIEW S2-4).
 *
 * Only the methods the notification path needs are implemented; it never reads channel history
 * (RESEARCH §4a) — `thread_map` is authoritative.
 */

export type Blocks = readonly unknown[];

export interface MinimalResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<MinimalResponse>;

/** Slack returned HTTP 429. `retryAfterSeconds` comes from the `Retry-After` header. */
export class SlackRateLimitedError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    readonly method: string,
  ) {
    super(`slack rate limited on ${method}; retry after ${retryAfterSeconds}s`);
    this.name = 'SlackRateLimitedError';
  }
}

/** Slack returned `ok:false`. `code` is the Slack error string, e.g. `not_in_channel`. */
export class SlackApiError extends Error {
  constructor(
    readonly code: string,
    readonly method: string,
  ) {
    super(`slack ${method} failed: ${code}`);
    this.name = 'SlackApiError';
  }
}

/** Slack error codes that mean "the bot is not in / cannot see this channel" (REVIEW S2-4). */
export const MEMBERSHIP_ERRORS = new Set([
  'not_in_channel',
  'channel_not_found',
  'is_archived',
  'no_permission',
  'method_not_supported_for_channel_type',
]);

export function isMembershipError(err: unknown): err is SlackApiError {
  return err instanceof SlackApiError && MEMBERSHIP_ERRORS.has(err.code);
}

export interface PostResult {
  ts: string;
  channel: string;
}

export interface SlackClient {
  postMessage(input: {
    channel: string;
    text: string;
    blocks?: Blocks;
    threadTs?: string;
  }): Promise<PostResult>;
  update(input: { channel: string; ts: string; text: string; blocks?: Blocks }): Promise<void>;
  postEphemeral(input: {
    channel: string;
    user: string;
    text: string;
    blocks?: Blocks;
  }): Promise<void>;
  /** Join a public channel. Returns whether the bot was already a member. Throws on private. */
  joinConversation(channel: string): Promise<{ alreadyInChannel: boolean }>;
  /** Open a modal with a `trigger_id` (views.open). Used on the gateway's S1-1 fast path. */
  openModal(triggerId: string, view: Record<string, unknown>): Promise<void>;
  /** Unfurl GitHub links (chat.unfurl): a map of URL → Block Kit blocks for that link. */
  unfurl(channel: string, ts: string, unfurls: Record<string, Blocks>): Promise<void>;
  /** Reply to a slash-command / interaction via its `response_url` (no bot token needed). */
  replyViaResponseUrl(
    responseUrl: string,
    input: { text: string; blocks?: Blocks; responseType?: 'ephemeral' | 'in_channel' },
  ): Promise<void>;
}

const DEFAULT_BASE = 'https://slack.com/api';

export function createSlackClient(opts: {
  token: string;
  fetch: FetchLike;
  baseUrl?: string;
  now?: () => number;
}): SlackClient {
  const base = opts.baseUrl ?? DEFAULT_BASE;

  async function call(
    method: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const res = await opts.fetch(`${base}/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${opts.token}`,
      },
      body: JSON.stringify(body),
    });

    if (res.status === 429) {
      const header = res.headers.get('retry-after');
      const retryAfter = header ? Number(header) : 1;
      throw new SlackRateLimitedError(Number.isFinite(retryAfter) ? retryAfter : 1, method);
    }

    const data = (await res.json()) as Record<string, unknown>;
    if (data['ok'] !== true) {
      throw new SlackApiError(String(data['error'] ?? 'unknown_error'), method);
    }
    return data;
  }

  return {
    async postMessage(input) {
      const data = await call('chat.postMessage', {
        channel: input.channel,
        text: input.text,
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      });
      return { ts: String(data['ts']), channel: String(data['channel'] ?? input.channel) };
    },

    async update(input) {
      await call('chat.update', {
        channel: input.channel,
        ts: input.ts,
        text: input.text,
        ...(input.blocks ? { blocks: input.blocks } : {}),
      });
    },

    async postEphemeral(input) {
      await call('chat.postEphemeral', {
        channel: input.channel,
        user: input.user,
        text: input.text,
        ...(input.blocks ? { blocks: input.blocks } : {}),
      });
    },

    async joinConversation(channel) {
      const data = await call('conversations.join', { channel });
      const warning = typeof data['warning'] === 'string' ? data['warning'] : '';
      return { alreadyInChannel: warning.includes('already_in_channel') };
    },

    async openModal(triggerId, view) {
      await call('views.open', { trigger_id: triggerId, view });
    },

    async unfurl(channel, ts, unfurls) {
      // chat.unfurl takes `unfurls` as a JSON-encoded map of URL → { blocks }.
      const map: Record<string, { blocks: Blocks }> = {};
      for (const [url, blocks] of Object.entries(unfurls)) map[url] = { blocks };
      await call('chat.unfurl', { channel, ts, unfurls: JSON.stringify(map) });
    },

    async replyViaResponseUrl(responseUrl, input) {
      // response_url posts are plain webhooks: no bot token, Slack returns "ok" as text, not JSON.
      const res = await opts.fetch(responseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          response_type: input.responseType ?? 'ephemeral',
          text: input.text,
          ...(input.blocks ? { blocks: input.blocks } : {}),
        }),
      });
      if (res.status === 429) {
        const header = res.headers.get('retry-after');
        const retryAfter = header ? Number(header) : 1;
        throw new SlackRateLimitedError(
          Number.isFinite(retryAfter) ? retryAfter : 1,
          'response_url',
        );
      }
      if (res.status >= 400) {
        throw new SlackApiError(`http_${res.status}`, 'response_url');
      }
    },
  };
}
