import type { EventEnvelope } from '@ghsp/core';
import type { ThreadKey, ThreadMapStore } from '@ghsp/store';
import { type SlackClient, SlackRateLimitedError, isMembershipError } from '@ghsp/slack-client';
import { Backpressure } from '@ghsp/resilience';
import type { NotifyDeps } from './deps.js';
import { extractPullRequest, matchesFilters, type PrState } from './github-payload.js';
import { renderPullRequest, renderReply } from './render.js';

export interface NotifyResult {
  channels: number;
  posted: number;
  updated: number;
  repliesPosted: number;
  skippedStale: number;
  skippedNoMembership: number;
  /** Set when the resource version was already rendered within the coalesce window. */
  coalesced: boolean;
  /** Set when a Slack 429 or backpressure was hit; the consumer requeues after this delay. */
  rateLimited?: { retryAfterSeconds: number };
}

function emptyResult(): NotifyResult {
  return {
    channels: 0,
    posted: 0,
    updated: 0,
    repliesPosted: 0,
    skippedStale: 0,
    skippedNoMembership: 0,
    coalesced: false,
  };
}

/**
 * Flow A (ARCHITECTURE §4): match subscriptions → render from current state → post the parent once
 * (atomic claim, S1-2) or edit it (state-version guard, S1-4), with a threaded reply on milestones.
 * Pure over injected deps. Phase 3 handles `pull_request*` / `pull_request_review*`.
 */
export async function handleNotification(
  envelope: EventEnvelope,
  payload: Record<string, unknown>,
  deps: NotifyDeps,
): Promise<NotifyResult> {
  const result = emptyResult();
  if (envelope.source !== 'github' || envelope.tenant_id === null) return result;

  const pr = extractPullRequest(payload, envelope.type);
  if (!pr) return result;

  const tenantId = envelope.tenant_id;
  const eventSegment = envelope.type.split('.')[0] ?? envelope.type;
  const subs = await deps.listSubscriptions(tenantId, pr.fullName, eventSegment);
  if (subs.length === 0) return result;

  const stateVersion = pr.stateVersionMs > 0 ? pr.stateVersionMs : envelope.state_version;
  const resourceKey = `pr:${pr.fullName}#${pr.number}`;

  // Coalesce (S1/§3): if this resource version was already rendered within the dedupe window,
  // suppress the redundant edit. Ordering across channels is still guarded per-channel below.
  if (deps.coalescer && !(await deps.coalescer.shouldRender(resourceKey, stateVersion))) {
    result.coalesced = true;
    return result;
  }

  const slack = await deps.slackFor(tenantId);

  for (const sub of subs) {
    if (!matchesFilters(sub.filters, pr)) continue;
    result.channels += 1;
    const key: ThreadKey = { tenantId, resourceKey, channelId: sub.channelId };

    // Admission control (§1/§2/§5): breaker + per-channel + per-tenant buckets. A refusal requeues.
    try {
      await deps.gate?.check(tenantId, sub.channelId);
    } catch (err) {
      if (err instanceof Backpressure) {
        recordRequeue(result, err.retryAfterSeconds);
        deps.logger.warn(
          { channel: sub.channelId, retry_after: err.retryAfterSeconds },
          'backpressure; will requeue',
        );
        continue;
      }
      throw err;
    }

    try {
      await deliverToChannel(key, pr, envelope.type, stateVersion, slack, deps.threadMap, result);
      deps.gate?.recordSuccess();
    } catch (err) {
      if (err instanceof SlackRateLimitedError) {
        // Throttling, not an outage: requeue but do not trip the breaker.
        recordRequeue(result, err.retryAfterSeconds);
        deps.logger.warn(
          { channel: sub.channelId, retry_after: err.retryAfterSeconds },
          'slack rate limited; will requeue',
        );
        continue;
      }
      deps.gate?.recordFailure();
      throw err;
    }
  }
  return result;
}

function recordRequeue(result: NotifyResult, retryAfterSeconds: number): void {
  const prev = result.rateLimited?.retryAfterSeconds ?? 0;
  result.rateLimited = { retryAfterSeconds: Math.max(prev, retryAfterSeconds) };
}

async function deliverToChannel(
  key: ThreadKey,
  pr: PrState,
  eventType: string,
  stateVersion: number,
  slack: SlackClient,
  threadMap: ThreadMapStore,
  result: NotifyResult,
): Promise<void> {
  const existing = await threadMap.getThread(key);

  // No parent yet (or a prior claim is mid-flight with no ts): try to claim and post the parent.
  if (!existing || existing.ts === undefined) {
    const claim = await threadMap.claimThread(key);
    if (!claim.claimed) {
      // Lost the race: another worker is posting (or already did). Re-read.
      const after = await threadMap.getThread(key);
      if (!after || after.ts === undefined) return; // winner will post; nothing to do
      await updateParent(key, pr, eventType, stateVersion, after.ts, slack, threadMap, result);
      return;
    }

    const rendered = renderPullRequest(pr, key.channelId);
    const posted = await withMembership(slack, key.channelId, () =>
      slack.postMessage({ channel: key.channelId, text: rendered.text, blocks: rendered.blocks }),
    );
    if (posted === 'no_membership') {
      result.skippedNoMembership += 1;
      return;
    }
    await threadMap.commitThread(key, posted.ts, stateVersion);
    result.posted += 1;
    return;
  }

  // Parent exists: edit it, guarded by the state version.
  await updateParent(key, pr, eventType, stateVersion, existing.ts, slack, threadMap, result);
}

async function updateParent(
  key: ThreadKey,
  pr: PrState,
  eventType: string,
  stateVersion: number,
  ts: string,
  slack: SlackClient,
  threadMap: ThreadMapStore,
  result: NotifyResult,
): Promise<void> {
  const advanced = await threadMap.tryAdvanceVersion(key, stateVersion);
  if (!advanced) {
    result.skippedStale += 1;
    return;
  }

  const rendered = renderPullRequest(pr, key.channelId);
  const updated = await withMembership(slack, key.channelId, () =>
    slack.update({ channel: key.channelId, ts, text: rendered.text, blocks: rendered.blocks }),
  );
  if (updated === 'no_membership') {
    result.skippedNoMembership += 1;
    return;
  }
  result.updated += 1;

  const reply = renderReply(pr, eventType);
  if (reply) {
    const sent = await withMembership(slack, key.channelId, () =>
      slack.postMessage({
        channel: key.channelId,
        text: reply.text,
        blocks: reply.blocks,
        threadTs: ts,
      }),
    );
    if (sent !== 'no_membership') result.repliesPosted += 1;
  }
}

/**
 * Run a Slack call; on a membership error (REVIEW S2-4) try to self-join the (public) channel once
 * and retry. If the channel is private / still unreachable, return `'no_membership'` so the caller
 * skips it — the invite prompt is surfaced at `/github subscribe` time, not here. Rate-limit errors
 * propagate to the caller to requeue.
 */
async function withMembership<T>(
  slack: SlackClient,
  channel: string,
  fn: () => Promise<T>,
): Promise<T | 'no_membership'> {
  try {
    return await fn();
  } catch (err) {
    if (!isMembershipError(err)) throw err;
    try {
      await slack.joinConversation(channel);
    } catch {
      return 'no_membership';
    }
    try {
      return await fn();
    } catch (err2) {
      if (isMembershipError(err2)) return 'no_membership';
      throw err2;
    }
  }
}
