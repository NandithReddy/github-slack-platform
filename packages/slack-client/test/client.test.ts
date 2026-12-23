import { describe, it, expect } from 'vitest';
import {
  createSlackClient,
  SlackApiError,
  isMembershipError,
  type FetchLike,
  type MinimalResponse,
} from '../src/client.js';

function response(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): MinimalResponse {
  return {
    status,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    json: () => Promise.resolve(body),
  };
}

/** Records calls and returns queued responses. */
function fakeFetch(
  responses: MinimalResponse[],
): FetchLike & { calls: { url: string; body: unknown }[] } {
  const calls: { url: string; body: unknown }[] = [];
  const fn = ((url, init) => {
    calls.push({ url, body: JSON.parse(init.body) as unknown });
    return Promise.resolve(responses.shift() ?? response(200, { ok: true }));
  }) as FetchLike & { calls: { url: string; body: unknown }[] };
  fn.calls = calls;
  return fn;
}

describe('slack client', () => {
  it('postMessage returns the ts and sends blocks + thread_ts', async () => {
    const fetch = fakeFetch([response(200, { ok: true, ts: '123.456', channel: 'C1' })]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    const res = await client.postMessage({
      channel: 'C1',
      text: 'hi',
      blocks: [{ type: 'section' }],
      threadTs: '100.1',
    });
    expect(res).toEqual({ ts: '123.456', channel: 'C1' });
    expect(fetch.calls[0]?.url).toBe('https://slack.com/api/chat.postMessage');
    expect(fetch.calls[0]?.body).toMatchObject({ channel: 'C1', thread_ts: '100.1' });
  });

  it('update calls chat.update with the ts', async () => {
    const fetch = fakeFetch([response(200, { ok: true })]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    await client.update({ channel: 'C1', ts: '123.456', text: 'edited' });
    expect(fetch.calls[0]?.url).toBe('https://slack.com/api/chat.update');
    expect(fetch.calls[0]?.body).toMatchObject({ ts: '123.456', text: 'edited' });
  });

  it('throws SlackRateLimitedError with Retry-After on 429', async () => {
    const fetch = fakeFetch([response(429, {}, { 'retry-after': '7' })]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    await expect(client.postMessage({ channel: 'C1', text: 'x' })).rejects.toMatchObject({
      name: 'SlackRateLimitedError',
      retryAfterSeconds: 7,
    });
  });

  it('throws SlackApiError on ok:false and flags membership errors', async () => {
    const fetch = fakeFetch([response(200, { ok: false, error: 'not_in_channel' })]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    const err = await client.postMessage({ channel: 'C1', text: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlackApiError);
    expect(isMembershipError(err)).toBe(true);
  });

  it('joinConversation detects already-in-channel from the warning', async () => {
    const fetch = fakeFetch([response(200, { ok: true, warning: 'already_in_channel' })]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    expect(await client.joinConversation('C1')).toEqual({ alreadyInChannel: true });
  });

  it('joinConversation surfaces private-channel refusal as a membership error', async () => {
    const fetch = fakeFetch([
      response(200, { ok: false, error: 'method_not_supported_for_channel_type' }),
    ]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    const err = await client.joinConversation('C_private').catch((e: unknown) => e);
    expect(isMembershipError(err)).toBe(true);
  });

  it('openModal calls views.open with the trigger_id and view', async () => {
    const fetch = fakeFetch([response(200, { ok: true })]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    await client.openModal('trig-1', { type: 'modal', callback_id: 'cb' });
    expect(fetch.calls[0]?.url).toBe('https://slack.com/api/views.open');
    expect(fetch.calls[0]?.body).toMatchObject({
      trigger_id: 'trig-1',
      view: { callback_id: 'cb' },
    });
  });

  it('replyViaResponseUrl posts to the given url', async () => {
    const fetch = fakeFetch([response(200, 'ok')]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    await client.replyViaResponseUrl('https://hooks.slack/abc', {
      text: 'done',
      responseType: 'ephemeral',
    });
    expect(fetch.calls[0]?.url).toBe('https://hooks.slack/abc');
    expect(fetch.calls[0]?.body).toMatchObject({ response_type: 'ephemeral', text: 'done' });
  });

  it('unfurl sends chat.unfurl with a JSON-encoded url→blocks map', async () => {
    const fetch = fakeFetch([response(200, { ok: true })]);
    const client = createSlackClient({ token: 'xoxb-x', fetch });
    const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: 'PR #42' } }];
    await client.unfurl('C1', '123.456', { 'https://github.com/acme/web/pull/42': blocks });
    expect(fetch.calls[0]?.url).toBe('https://slack.com/api/chat.unfurl');
    const body = fetch.calls[0]?.body as { channel: string; ts: string; unfurls: string };
    expect(body).toMatchObject({ channel: 'C1', ts: '123.456' });
    expect(JSON.parse(body.unfurls)).toEqual({
      'https://github.com/acme/web/pull/42': { blocks },
    });
  });
});
