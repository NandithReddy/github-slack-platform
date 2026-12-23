import type { Logger } from '@ghsp/observability';
import type { ThreadKey, ThreadMapStore, ThreadEntry } from '@ghsp/store';
import type { SlackClient, PostResult, Blocks } from '@ghsp/slack-client';
import { buildEnvelope, type EventEnvelope } from '@ghsp/core';
import type { BackpressureGate, Coalescer } from '@ghsp/resilience';
import type { NotifyDeps, MatchedSubscription } from '../src/deps.js';

export function fakeLogger(): Logger {
  const noop = (): void => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
  } as unknown as Logger;
}

/** In-memory thread_map with the same claim / commit / version-guard semantics as the real store. */
export function makeThreadMap(): ThreadMapStore {
  const m = new Map<string, ThreadEntry>();
  const id = (k: ThreadKey): string => `${k.tenantId}#${k.resourceKey}#${k.channelId}`;
  return {
    claimThread(k) {
      const key = id(k);
      const existing = m.get(key);
      if (existing) return Promise.resolve({ claimed: false, entry: { ...existing } });
      m.set(key, { ts: undefined, stateVersion: 0, state: 'claiming' });
      return Promise.resolve({ claimed: true, entry: undefined });
    },
    commitThread(k, ts, stateVersion) {
      m.set(id(k), { ts, stateVersion, state: 'posted' });
      return Promise.resolve();
    },
    getThread(k) {
      const e = m.get(id(k));
      return Promise.resolve(e ? { ...e } : undefined);
    },
    tryAdvanceVersion(k, stateVersion) {
      const e = m.get(id(k));
      if (!e || e.stateVersion >= stateVersion) return Promise.resolve(false);
      m.set(id(k), { ...e, stateVersion });
      return Promise.resolve(true);
    },
  };
}

export interface RecordedPost {
  channel: string;
  text: string;
  threadTs?: string | undefined;
}

export interface FakeSlack extends SlackClient {
  posts: RecordedPost[];
  updates: { channel: string; ts: string; text: string }[];
  joins: string[];
  responses: { url: string; text: string }[];
}

/**
 * A programmable Slack client. `behavior` can throw per method (e.g. a 429 or a membership error);
 * it runs before the call is recorded, so a throw records nothing.
 */
export function fakeSlack(behavior?: {
  postMessage?: (input: RecordedPost) => void;
  update?: () => void;
  joinConversation?: (channel: string) => void;
}): FakeSlack {
  let seq = 0;
  const client: FakeSlack = {
    posts: [],
    updates: [],
    joins: [],
    responses: [],
    postMessage(input): Promise<PostResult> {
      behavior?.postMessage?.(input);
      client.posts.push({ channel: input.channel, text: input.text, threadTs: input.threadTs });
      seq += 1;
      return Promise.resolve({ ts: `ts-${seq}`, channel: input.channel });
    },
    update(input): Promise<void> {
      behavior?.update?.();
      client.updates.push({ channel: input.channel, ts: input.ts, text: input.text });
      return Promise.resolve();
    },
    postEphemeral(): Promise<void> {
      return Promise.resolve();
    },
    openModal(): Promise<void> {
      return Promise.resolve();
    },
    unfurl(): Promise<void> {
      return Promise.resolve();
    },
    joinConversation(channel): Promise<{ alreadyInChannel: boolean }> {
      behavior?.joinConversation?.(channel);
      client.joins.push(channel);
      return Promise.resolve({ alreadyInChannel: false });
    },
    replyViaResponseUrl(url, input: { text: string; blocks?: Blocks }): Promise<void> {
      client.responses.push({ url, text: input.text });
      return Promise.resolve();
    },
  };
  return client;
}

export function makeNotifyDeps(input: {
  subscriptions: MatchedSubscription[];
  slack: SlackClient;
  threadMap?: ThreadMapStore;
  gate?: BackpressureGate;
  coalescer?: Coalescer;
}): NotifyDeps {
  return {
    listSubscriptions: () => Promise.resolve(input.subscriptions),
    threadMap: input.threadMap ?? makeThreadMap(),
    slackFor: () => Promise.resolve(input.slack),
    logger: fakeLogger(),
    gate: input.gate,
    coalescer: input.coalescer,
  };
}

/**
 * A fake backpressure gate: `admit` decides whether `check` throws. Records success/failure calls
 * so a test can assert the breaker was (or was not) fed.
 */
export function fakeGate(admit: (tenantId: string, channelId: string) => void): BackpressureGate & {
  successes: number;
  failures: number;
} {
  const g = {
    successes: 0,
    failures: 0,
    check: (tenantId: string, channelId: string): Promise<void> => {
      admit(tenantId, channelId);
      return Promise.resolve();
    },
    recordSuccess: (): void => {
      g.successes += 1;
    },
    recordFailure: (): void => {
      g.failures += 1;
    },
  };
  return g;
}

/** A fake coalescer backed by a simple in-memory last-version map. */
export function fakeCoalescer(): Coalescer {
  const last = new Map<string, number>();
  return {
    shouldRender: (key: string, version: number): Promise<boolean> => {
      const prev = last.get(key);
      if (prev !== undefined && version <= prev) return Promise.resolve(false);
      last.set(key, version);
      return Promise.resolve(true);
    },
  };
}

const TENANT = '11111111-1111-1111-1111-111111111111';

/** A GitHub notification envelope + PR payload for the given event/state. */
export function prEvent(opts: {
  type: string;
  number?: number;
  state?: string;
  merged?: boolean;
  mergedAt?: string;
  updatedAt?: string;
  reviewState?: string;
  draft?: boolean;
  baseRef?: string;
  author?: string;
  labels?: string[];
}): { envelope: EventEnvelope; payload: Record<string, unknown> } {
  const number = opts.number ?? 42;
  const envelope = buildEnvelope({
    source: 'github',
    type: opts.type,
    delivery_id: `d-${Math.random()}`,
    resource_key: `pr:acme/web#${number}`,
    payload_ref: 'inline',
    tenant_id: TENANT,
  });
  const payload: Record<string, unknown> = {
    repository: { full_name: 'acme/web' },
    pull_request: {
      number,
      title: 'Add widget',
      html_url: `https://github.com/acme/web/pull/${number}`,
      user: { login: opts.author ?? 'octocat' },
      state: opts.state ?? 'open',
      draft: opts.draft ?? false,
      merged: opts.merged ?? false,
      merged_at: opts.mergedAt,
      updated_at: opts.updatedAt ?? '2026-01-01T00:00:00Z',
      base: { ref: opts.baseRef ?? 'main' },
      labels: (opts.labels ?? []).map((name) => ({ name })),
    },
  };
  if (opts.reviewState) payload['review'] = { state: opts.reviewState };
  return { envelope, payload };
}

export { TENANT };
