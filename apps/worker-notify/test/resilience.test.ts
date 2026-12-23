import { describe, it, expect } from 'vitest';
import { Backpressure } from '@ghsp/resilience';
import { handleNotification } from '../src/notify.js';
import {
  makeThreadMap,
  makeNotifyDeps,
  fakeSlack,
  fakeGate,
  fakeCoalescer,
  prEvent,
} from './helpers.js';

const SUB = [{ channelId: 'C1', filters: {} }];

describe('handleNotification — backpressure gate (crit 1,2,5)', () => {
  it('requeues (does not post) when the gate throws Backpressure', async () => {
    const slack = fakeSlack();
    const gate = fakeGate(() => {
      throw new Backpressure(7);
    });
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: SUB, slack, gate }),
    );
    expect(slack.posts).toHaveLength(0);
    expect(result.posted).toBe(0);
    expect(result.rateLimited?.retryAfterSeconds).toBe(7);
  });

  it('admits the post and records a breaker success on delivery', async () => {
    const slack = fakeSlack();
    const gate = fakeGate(() => {});
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: SUB, slack, gate }),
    );
    expect(slack.posts).toHaveLength(1);
    expect(gate.successes).toBe(1);
    expect(gate.failures).toBe(0);
  });

  it('throttles only the backpressured channel, delivering to the others', async () => {
    const slack = fakeSlack();
    const gate = fakeGate((_t, channel) => {
      if (channel === 'C1') throw new Backpressure(3);
    });
    const subs = [
      { channelId: 'C1', filters: {} },
      { channelId: 'C2', filters: {} },
    ];
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: subs, slack, gate }),
    );
    expect(slack.posts.map((p) => p.channel)).toEqual(['C2']);
    expect(result.rateLimited?.retryAfterSeconds).toBe(3);
  });
});

describe('handleNotification — coalescing (crit 3)', () => {
  it('collapses a burst of same/stale versions to one render', async () => {
    const slack = fakeSlack();
    const threadMap = makeThreadMap();
    const coalescer = fakeCoalescer();
    const deps = makeNotifyDeps({ subscriptions: SUB, slack, threadMap, coalescer });

    // Three events at the same updated_at (same state version) — a redelivery burst.
    const at = '2026-02-01T00:00:00Z';
    const a = prEvent({ type: 'pull_request.opened', updatedAt: at });
    const b = prEvent({ type: 'pull_request.edited', updatedAt: at });
    const c = prEvent({ type: 'pull_request.edited', updatedAt: at });

    const r1 = await handleNotification(a.envelope, a.payload, deps);
    const r2 = await handleNotification(b.envelope, b.payload, deps);
    const r3 = await handleNotification(c.envelope, c.payload, deps);

    expect(r1.posted).toBe(1);
    expect(r2.coalesced).toBe(true);
    expect(r3.coalesced).toBe(true);
    expect(slack.posts).toHaveLength(1);
    expect(slack.updates).toHaveLength(0);
  });

  it('renders again when the state version advances', async () => {
    const slack = fakeSlack();
    const threadMap = makeThreadMap();
    const coalescer = fakeCoalescer();
    const deps = makeNotifyDeps({ subscriptions: SUB, slack, threadMap, coalescer });

    const open = prEvent({ type: 'pull_request.opened', updatedAt: '2026-02-01T00:00:00Z' });
    const later = prEvent({ type: 'pull_request.edited', updatedAt: '2026-02-02T00:00:00Z' });

    const r1 = await handleNotification(open.envelope, open.payload, deps);
    const r2 = await handleNotification(later.envelope, later.payload, deps);

    expect(r1.posted).toBe(1);
    expect(r2.coalesced).toBe(false);
    expect(slack.updates).toHaveLength(1);
  });
});
