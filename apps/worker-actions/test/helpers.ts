import type { Logger } from '@ghsp/observability';
import type { SlackClient, PostResult, Blocks } from '@ghsp/slack-client';
import type { PolicyRow } from '@ghsp/store';
import type { GithubUserActions } from '@ghsp/github-client';
import type { ActionDeps, AuditInput } from '../src/deps.js';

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

export interface RecordedPost {
  channel: string;
  text: string;
  threadTs?: string | undefined;
}

export interface FakeSlack extends SlackClient {
  posts: RecordedPost[];
  updates: { channel: string; ts: string; text: string }[];
  ephemerals: { channel: string; user: string; text: string }[];
  joins: string[];
  responses: { url: string; text: string }[];
  unfurls: { channel: string; ts: string; urls: string[] }[];
}

/** A programmable Slack client that records calls; `behavior` can throw per method before recording. */
export function fakeSlack(behavior?: {
  update?: () => void;
  postEphemeral?: () => void;
  joinConversation?: (channel: string) => void;
}): FakeSlack {
  let seq = 0;
  const client: FakeSlack = {
    posts: [],
    updates: [],
    ephemerals: [],
    joins: [],
    responses: [],
    unfurls: [],
    postMessage(input): Promise<PostResult> {
      client.posts.push({ channel: input.channel, text: input.text, threadTs: input.threadTs });
      seq += 1;
      return Promise.resolve({ ts: `ts-${seq}`, channel: input.channel });
    },
    update(input): Promise<void> {
      behavior?.update?.();
      client.updates.push({ channel: input.channel, ts: input.ts, text: input.text });
      return Promise.resolve();
    },
    postEphemeral(input): Promise<void> {
      behavior?.postEphemeral?.();
      client.ephemerals.push({ channel: input.channel, user: input.user, text: input.text });
      return Promise.resolve();
    },
    joinConversation(channel): Promise<{ alreadyInChannel: boolean }> {
      behavior?.joinConversation?.(channel);
      client.joins.push(channel);
      return Promise.resolve({ alreadyInChannel: false });
    },
    openModal(): Promise<void> {
      return Promise.resolve();
    },
    unfurl(channel, ts, unfurls): Promise<void> {
      client.unfurls.push({ channel, ts, urls: Object.keys(unfurls) });
      return Promise.resolve();
    },
    replyViaResponseUrl(url, input: { text: string; blocks?: Blocks }): Promise<void> {
      client.responses.push({ url, text: input.text });
      return Promise.resolve();
    },
  };
  return client;
}

export interface FakeGithub extends GithubUserActions {
  calls: { method: string; repo: string; ref: number; body?: string | undefined }[];
}

/** A GitHub user-action client that records calls; `throwErr` is raised by every method. */
export function fakeGithub(throwErr?: unknown): FakeGithub {
  const gh: FakeGithub = {
    calls: [],
    approvePullRequest(repo, prNumber, body): Promise<void> {
      if (throwErr) return Promise.reject(throwErr);
      gh.calls.push({ method: 'approve', repo, ref: prNumber, body });
      return Promise.resolve();
    },
    mergePullRequest(repo, prNumber): Promise<{ merged: boolean }> {
      if (throwErr) return Promise.reject(throwErr);
      gh.calls.push({ method: 'merge', repo, ref: prNumber });
      return Promise.resolve({ merged: true });
    },
    createIssueComment(repo, number, body): Promise<void> {
      if (throwErr) return Promise.reject(throwErr);
      gh.calls.push({ method: 'comment', repo, ref: number, body });
      return Promise.resolve();
    },
    rerunWorkflow(repo, runId): Promise<void> {
      if (throwErr) return Promise.reject(throwErr);
      gh.calls.push({ method: 'rerun', repo, ref: runId });
      return Promise.resolve();
    },
  };
  return gh;
}

export interface FakeState {
  slack: FakeSlack;
  github: FakeGithub;
  audits: (AuditInput & { tenantId: string })[];
  responses: { url: string; text: string }[];
}

/** Build ActionDeps over in-memory fakes. Omit `token` to simulate an unlinked user. */
export function makeActionDeps(input?: {
  tenantId?: string | undefined;
  token?: string | undefined;
  policy?: PolicyRow | undefined;
  slack?: FakeSlack;
  github?: FakeGithub;
}): { deps: ActionDeps; state: FakeState } {
  const slack = input?.slack ?? fakeSlack();
  const github = input?.github ?? fakeGithub();
  const state: FakeState = { slack, github, audits: [], responses: [] };
  const tenantId = input && 'tenantId' in input ? input.tenantId : 'tenant-1';
  const deps: ActionDeps = {
    resolveTenant: () => Promise.resolve(tenantId),
    userTokenFor: () => Promise.resolve(input?.token),
    getPolicy: () => Promise.resolve(input?.policy),
    appendAudit: (tid, entry) => {
      state.audits.push({ tenantId: tid, ...entry });
      return Promise.resolve();
    },
    githubActionsFor: () => github,
    slackFor: () => Promise.resolve(slack),
    postResponse: (url, text) => {
      state.responses.push({ url, text });
      return Promise.resolve();
    },
    logger: fakeLogger(),
  };
  return { deps, state };
}
