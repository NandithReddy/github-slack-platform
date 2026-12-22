import { describe, it, expect } from 'vitest';
import { SlackApiError, SlackRateLimitedError } from '@ghsp/slack-client';
import { handleNotification } from '../src/notify.js';
import { makeThreadMap, makeNotifyDeps, fakeSlack, prEvent } from './helpers.js';

const SUB = [{ channelId: 'C1', filters: {} }];

describe('handleNotification — routing (crit 1)', () => {
  it('posts to a subscribed channel', async () => {
    const slack = fakeSlack();
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: SUB, slack }),
    );
    expect(result.posted).toBe(1);
    expect(slack.posts).toHaveLength(1);
  });

  it('does nothing when there is no subscription', async () => {
    const slack = fakeSlack();
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: [], slack }),
    );
    expect(result.posted).toBe(0);
    expect(slack.posts).toHaveLength(0);
  });

  it('applies branch/author/label filters', async () => {
    const slack = fakeSlack();
    const subs = [{ channelId: 'C1', filters: { branch: 'release' } }];
    const { envelope, payload } = prEvent({ type: 'pull_request.opened', baseRef: 'main' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: subs, slack }),
    );
    expect(result.channels).toBe(0);
    expect(slack.posts).toHaveLength(0);
  });
});

describe('handleNotification — one threaded, updating message (crit 2,3,5)', () => {
  it('open → approve → merge yields one parent, edits, and milestone replies', async () => {
    const slack = fakeSlack();
    const threadMap = makeThreadMap();
    const deps = makeNotifyDeps({ subscriptions: SUB, slack, threadMap });

    const open = prEvent({ type: 'pull_request.opened', updatedAt: '2026-01-01T00:00:00Z' });
    const approve = prEvent({
      type: 'pull_request_review.submitted',
      reviewState: 'approved',
      updatedAt: '2026-01-02T00:00:00Z',
    });
    const merge = prEvent({
      type: 'pull_request.closed',
      merged: true,
      mergedAt: '2026-01-03T00:00:00Z',
      updatedAt: '2026-01-03T00:00:00Z',
    });

    const r1 = await handleNotification(open.envelope, open.payload, deps);
    const r2 = await handleNotification(approve.envelope, approve.payload, deps);
    const r3 = await handleNotification(merge.envelope, merge.payload, deps);

    expect(r1.posted).toBe(1);
    expect(r2.updated).toBe(1);
    expect(r3.updated).toBe(1);

    // Exactly one parent (no threadTs); approve + merge each added a threaded reply.
    const parents = slack.posts.filter((p) => p.threadTs === undefined);
    const replies = slack.posts.filter((p) => p.threadTs !== undefined);
    expect(parents).toHaveLength(1);
    expect(replies).toHaveLength(2);
    expect(slack.updates).toHaveLength(2);
    expect(replies[0]?.text).toContain('Approved');
    expect(replies[1]?.text).toContain('Merged');
  });

  it('a concurrent duplicate claim does not create a second parent (S1-2)', async () => {
    const slack = fakeSlack();
    const threadMap = makeThreadMap();
    const deps = makeNotifyDeps({ subscriptions: SUB, slack, threadMap });
    const e = prEvent({ type: 'pull_request.opened' });

    await Promise.all([
      handleNotification(e.envelope, e.payload, deps),
      handleNotification(e.envelope, e.payload, deps),
    ]);

    expect(slack.posts.filter((p) => p.threadTs === undefined)).toHaveLength(1);
  });
});

describe('handleNotification — state-version guard (crit 4)', () => {
  it('refuses an older render and keeps the newer one', async () => {
    const slack = fakeSlack();
    const threadMap = makeThreadMap();
    const deps = makeNotifyDeps({ subscriptions: SUB, slack, threadMap });

    const open = prEvent({ type: 'pull_request.opened', updatedAt: '2026-01-05T00:00:00Z' });
    await handleNotification(open.envelope, open.payload, deps);

    // An out-of-order, older event arrives.
    const stale = prEvent({ type: 'pull_request.synchronize', updatedAt: '2026-01-04T00:00:00Z' });
    const rStale = await handleNotification(stale.envelope, stale.payload, deps);
    expect(rStale.skippedStale).toBe(1);
    expect(slack.updates).toHaveLength(0);

    // A newer event does update.
    const newer = prEvent({ type: 'pull_request.synchronize', updatedAt: '2026-01-06T00:00:00Z' });
    const rNewer = await handleNotification(newer.envelope, newer.payload, deps);
    expect(rNewer.updated).toBe(1);
    expect(slack.updates).toHaveLength(1);
  });
});

describe('handleNotification — rate limits (crit 6)', () => {
  it('surfaces a Slack 429 as a requeue signal without posting', async () => {
    const slack = fakeSlack({
      postMessage: () => {
        throw new SlackRateLimitedError(5, 'chat.postMessage');
      },
    });
    const threadMap = makeThreadMap();
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: SUB, slack, threadMap }),
    );
    expect(result.rateLimited?.retryAfterSeconds).toBe(5);
    expect(result.posted).toBe(0);
    expect(slack.posts).toHaveLength(0);
    // No parent ts was committed, so nothing leaked.
    const entry = await threadMap.getThread({
      tenantId: envelope.tenant_id as string,
      resourceKey: 'pr:acme/web#42',
      channelId: 'C1',
    });
    expect(entry?.ts).toBeUndefined();
  });
});

describe('handleNotification — channel membership (crit 7)', () => {
  it('self-joins a public channel and retries the post', async () => {
    let firstCall = true;
    const slack = fakeSlack({
      postMessage: () => {
        if (firstCall) {
          firstCall = false;
          throw new SlackApiError('not_in_channel', 'chat.postMessage');
        }
      },
    });
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: SUB, slack }),
    );
    expect(slack.joins).toEqual(['C1']);
    expect(result.posted).toBe(1);
    expect(slack.posts).toHaveLength(1);
  });

  it('skips a private channel it cannot join (no crash)', async () => {
    const slack = fakeSlack({
      postMessage: () => {
        throw new SlackApiError('not_in_channel', 'chat.postMessage');
      },
      joinConversation: () => {
        throw new SlackApiError('method_not_supported_for_channel_type', 'conversations.join');
      },
    });
    const { envelope, payload } = prEvent({ type: 'pull_request.opened' });
    const result = await handleNotification(
      envelope,
      payload,
      makeNotifyDeps({ subscriptions: SUB, slack }),
    );
    expect(result.skippedNoMembership).toBe(1);
    expect(result.posted).toBe(0);
  });
});
