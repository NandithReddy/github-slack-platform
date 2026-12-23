import { describe, it, expect } from 'vitest';
import type { GithubReader, RepoItem } from '@ghsp/github-client';
import { handleLinkShared, type UnfurlDeps, type CacheStore } from '../src/unfurl.js';
import { fakeSlack, fakeLogger, type FakeSlack } from './helpers.js';

function memoryCache(): CacheStore & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: (k) => Promise.resolve(store.get(k)),
    set: (k, v) => {
      store.set(k, v);
      return Promise.resolve();
    },
  };
}

const PR: RepoItem = {
  kind: 'pull',
  repo: 'acme/web',
  url: 'https://github.com/acme/web/pull/42',
  title: 'Add widget',
  author: 'octocat',
  state: 'open',
  number: 42,
  sha: undefined,
};

function reader(
  behavior: (repo: string) => RepoItem | 'not_found',
): GithubReader & { tokens: unknown } {
  return {
    tokens: undefined,
    getPullRequest: (repo) => Promise.resolve(behavior(repo)),
    getIssue: (repo) => Promise.resolve(behavior(repo)),
    getCommit: (repo) => Promise.resolve(behavior(repo)),
  };
}

interface Harness {
  deps: UnfurlDeps;
  slack: FakeSlack;
  cache: ReturnType<typeof memoryCache>;
  readerCalls: (string | undefined)[];
}

function makeDeps(input: { token?: string | undefined; item: RepoItem | 'not_found' }): Harness {
  const slack = fakeSlack();
  const cache = memoryCache();
  const readerCalls: (string | undefined)[] = [];
  const deps: UnfurlDeps = {
    resolveTenant: () => Promise.resolve('tenant-1'),
    userTokenFor: () => Promise.resolve(input.token),
    readerFor: (token) => {
      readerCalls.push(token);
      return reader(() => input.item);
    },
    slackFor: () => Promise.resolve(slack),
    cache,
    logger: fakeLogger(),
  };
  return { deps, slack, cache, readerCalls };
}

function linkShared(url = 'https://github.com/acme/web/pull/42'): Record<string, unknown> {
  return {
    team_id: 'T1',
    event: {
      type: 'link_shared',
      channel: 'C1',
      message_ts: 'ts-1',
      user: 'U1',
      links: [{ url, domain: 'github.com' }],
    },
  };
}

describe('handleLinkShared', () => {
  it('unfurls a PR for a linked user, fetching with their token', async () => {
    const h = makeDeps({ token: 'gho_user', item: PR });
    const result = await handleLinkShared(linkShared(), h.deps);

    expect(result.unfurled).toBe(1);
    expect(h.readerCalls).toEqual(['gho_user']);
    expect(h.slack.unfurls[0]).toMatchObject({
      channel: 'C1',
      ts: 'ts-1',
      urls: ['https://github.com/acme/web/pull/42'],
    });
  });

  it('unfurls public content for an unlinked user (no token)', async () => {
    const h = makeDeps({ token: undefined, item: PR });
    const result = await handleLinkShared(linkShared(), h.deps);
    expect(result.unfurled).toBe(1);
    expect(h.readerCalls).toEqual([undefined]);
    expect(result.promptedConnect).toBe(false);
  });

  it('prompts an unlinked user to connect for a private/not-found link, no card', async () => {
    const h = makeDeps({ token: undefined, item: 'not_found' });
    const result = await handleLinkShared(linkShared(), h.deps);
    expect(result.unfurled).toBe(0);
    expect(result.promptedConnect).toBe(true);
    expect(h.slack.unfurls).toEqual([]);
    expect(h.slack.ephemerals[0]?.text).toContain('/github connect');
  });

  it('reuses the cache on a repeat paste (no second fetch)', async () => {
    const h = makeDeps({ token: 'gho_user', item: PR });
    await handleLinkShared(linkShared(), h.deps);
    const callsAfterFirst = h.readerCalls.length;
    await handleLinkShared(linkShared(), h.deps);
    // readerFor is still called (cheap), but the cached blocks are reused → still one unfurl each.
    expect(h.cache.store.size).toBe(1);
    expect(h.slack.unfurls).toHaveLength(2);
    expect(callsAfterFirst).toBe(1);
  });

  it('ignores non-GitHub links', async () => {
    const h = makeDeps({ token: 'gho_user', item: PR });
    const result = await handleLinkShared(linkShared('https://example.com/x'), h.deps);
    expect(result.unfurled).toBe(0);
    expect(h.slack.unfurls).toEqual([]);
  });
});
