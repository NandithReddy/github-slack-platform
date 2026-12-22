import { describe, it, expect } from 'vitest';
import { ACTION_IDS, encodeActionTarget } from '@ghsp/core';
import {
  handleSlackInteractions,
  interactionNeedsModal,
} from '../src/handlers/slack-interactions.js';
import { makeHarness, slackFormHeaders } from './helpers.js';
import type { GatewayDeps } from '../src/deps.js';

const NOW = 1_700_000_000_000;
const TS = String(Math.floor(NOW / 1000));

function formReq(payload: unknown) {
  const body = Buffer.from(`payload=${encodeURIComponent(JSON.stringify(payload))}`);
  return {
    method: 'POST',
    path: '/slack/interactions',
    headers: slackFormHeaders(body, TS),
    rawBody: body,
  } as const;
}

const TARGET = { repo: 'acme/web', prNumber: 42, channelId: 'C1', messageTs: 'ts-1' };

function blockAction(actionId: string) {
  return {
    type: 'block_actions',
    team: { id: 'T1' },
    user: { id: 'U1' },
    trigger_id: 'trig-123',
    response_url: 'https://hooks.slack.test/r',
    actions: [{ action_id: actionId, value: encodeActionTarget(TARGET) }],
  };
}

/** Add S1-1 modal deps to a harness, recording the opened modal. */
function withModalDeps(deps: GatewayDeps): {
  deps: GatewayDeps;
  opened: { token: string; triggerId: string; view: Record<string, unknown> }[];
} {
  const opened: { token: string; triggerId: string; view: Record<string, unknown> }[] = [];
  return {
    deps: {
      ...deps,
      resolveBotToken: () => Promise.resolve('xoxb-token'),
      openModal: (token, triggerId, view) => {
        opened.push({ token, triggerId, view });
        return Promise.resolve();
      },
    },
    opened,
  };
}

describe('interactionNeedsModal', () => {
  it('is true only for the Comment button on a block_actions payload', () => {
    expect(interactionNeedsModal(blockAction(ACTION_IDS.comment))).toBe(true);
    expect(interactionNeedsModal(blockAction(ACTION_IDS.approve))).toBe(false);
    expect(interactionNeedsModal({ type: 'view_submission' })).toBe(false);
  });
});

describe('handleSlackInteractions', () => {
  it('opens the Comment modal synchronously and does NOT enqueue (S1-1)', async () => {
    const h = makeHarness({ now: () => NOW });
    const { deps, opened } = withModalDeps(h.deps);
    const res = await handleSlackInteractions(formReq(blockAction(ACTION_IDS.comment)), deps);

    expect(res.status).toBe(200);
    expect(h.enqueued).toHaveLength(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.triggerId).toBe('trig-123');
    expect(opened[0]?.token).toBe('xoxb-token');
  });

  it('enqueues a direct button (approve) on the interactive queue without opening a modal', async () => {
    const h = makeHarness({ now: () => NOW });
    const { deps, opened } = withModalDeps(h.deps);
    const res = await handleSlackInteractions(formReq(blockAction(ACTION_IDS.approve)), deps);

    expect(res.status).toBe(200);
    expect(opened).toHaveLength(0);
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]?.priority).toBe('interactive');
    expect(h.enqueued[0]?.envelope.type).toBe('slack.interaction');
  });

  it('enqueues a view_submission and acks with an empty body to close the modal', async () => {
    const h = makeHarness({ now: () => NOW });
    const { deps } = withModalDeps(h.deps);
    const res = await handleSlackInteractions(
      formReq({
        type: 'view_submission',
        team: { id: 'T1' },
        view: { callback_id: 'gh_comment_modal' },
      }),
      deps,
    );

    expect(res.status).toBe(200);
    expect(res.body).toBe('');
    expect(h.enqueued).toHaveLength(1);
  });

  it('falls back to enqueue for a Comment button when modal deps are not wired', async () => {
    const h = makeHarness({ now: () => NOW });
    const res = await handleSlackInteractions(formReq(blockAction(ACTION_IDS.comment)), h.deps);

    expect(res.status).toBe(200);
    expect(h.enqueued).toHaveLength(1);
  });

  it('rejects a forged signature without enqueueing or opening a modal', async () => {
    const h = makeHarness({ now: () => NOW });
    const { deps, opened } = withModalDeps(h.deps);
    const req = formReq(blockAction(ACTION_IDS.comment));
    const bad = { ...req, headers: { ...req.headers, 'x-slack-signature': 'v0=deadbeef' } };
    const res = await handleSlackInteractions(bad, deps);

    expect(res.status).toBe(401);
    expect(opened).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
  });
});
