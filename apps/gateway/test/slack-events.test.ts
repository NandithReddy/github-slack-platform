import { describe, it, expect } from 'vitest';
import { handleSlackEvents } from '../src/handlers/slack-events.js';
import { makeHarness, slackJsonHeaders } from './helpers.js';

const NOW = 1_700_000_000_000;
const TS = String(Math.floor(NOW / 1000));

function req(body: Buffer, headers: Record<string, string>) {
  return { method: 'POST', path: '/slack/events', headers, rawBody: body } as const;
}

describe('handleSlackEvents', () => {
  it('echoes the url_verification challenge and does not enqueue', async () => {
    const { deps, enqueued } = makeHarness({ now: () => NOW });
    const body = Buffer.from(JSON.stringify({ type: 'url_verification', challenge: 'abc123' }));
    const res = await handleSlackEvents(req(body, slackJsonHeaders(body, TS)), deps);

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body ?? '{}')).toEqual({ challenge: 'abc123' });
    expect(enqueued).toHaveLength(0);
  });

  it('enqueues a non-unfurl event_callback on the notification queue', async () => {
    const { deps, enqueued } = makeHarness({ now: () => NOW });
    const body = Buffer.from(
      JSON.stringify({
        type: 'event_callback',
        event_id: 'Ev1',
        team_id: 'T1',
        event: { type: 'app_mention' },
      }),
    );
    const res = await handleSlackEvents(req(body, slackJsonHeaders(body, TS)), deps);

    expect(res.status).toBe(200);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.priority).toBe('notification');
    expect(enqueued[0]?.envelope.type).toBe('app_mention');
    expect(enqueued[0]?.envelope.resource_key).toBe('slack:T1');
  });

  it('routes link_shared to the interactive queue (unfurl, worker-actions)', async () => {
    const { deps, enqueued } = makeHarness({ now: () => NOW });
    const body = Buffer.from(
      JSON.stringify({
        type: 'event_callback',
        event_id: 'Ev1b',
        team_id: 'T1',
        event: { type: 'link_shared' },
      }),
    );
    const res = await handleSlackEvents(req(body, slackJsonHeaders(body, TS)), deps);

    expect(res.status).toBe(200);
    expect(enqueued[0]?.priority).toBe('interactive');
    expect(enqueued[0]?.envelope.type).toBe('link_shared');
  });

  it('rejects an expired timestamp without enqueueing', async () => {
    const { deps, enqueued } = makeHarness({ now: () => NOW });
    const oldTs = String(Math.floor(NOW / 1000) - 600);
    const body = Buffer.from(
      JSON.stringify({ type: 'event_callback', event_id: 'Ev2', event: { type: 'link_shared' } }),
    );
    const res = await handleSlackEvents(req(body, slackJsonHeaders(body, oldTs)), deps);

    expect(res.status).toBe(401);
    expect(enqueued).toHaveLength(0);
  });

  it('rejects a forged signature', async () => {
    const { deps } = makeHarness({ now: () => NOW });
    const body = Buffer.from(
      JSON.stringify({ type: 'event_callback', event_id: 'Ev3', event: { type: 'link_shared' } }),
    );
    const headers = { ...slackJsonHeaders(body, TS), 'x-slack-signature': 'v0=deadbeef' };
    const res = await handleSlackEvents(req(body, headers), deps);

    expect(res.status).toBe(401);
  });
});
