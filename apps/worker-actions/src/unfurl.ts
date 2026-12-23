import { parseGithubUrl, type GithubLink } from '@ghsp/core';
import type { Logger } from '@ghsp/observability';
import type { SlackClient, Blocks } from '@ghsp/slack-client';
import type { GithubReader, RepoItem } from '@ghsp/github-client';
import { obj, str, arr } from './payload.js';

/**
 * Link unfurling (Flow C, ADR 0010). A `link_shared` event resolves the pasting user: a **linked**
 * user's own token fetches the content (their visibility); an **unlinked** user gets **public** repos
 * only, and a private/not-found link yields an ephemeral "connect GitHub" prompt rather than a card
 * rendered via the installation token (D-10, REVIEW S1-5). Repeated pastes are de-duplicated by a
 * short cache keyed on the resolved resource.
 */

export interface CacheStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface UnfurlDeps {
  resolveTenant(teamId: string): Promise<string | undefined>;
  /** The pasting Slack user's GitHub token, or `undefined` if unlinked. */
  userTokenFor(tenantId: string, slackUserId: string): Promise<string | undefined>;
  /** A GitHub reader bound to a token (linked user) or none (public-only probing). */
  readerFor(token: string | undefined): GithubReader;
  slackFor(tenantId: string): Promise<SlackClient>;
  cache: CacheStore;
  cacheTtlSeconds?: number | undefined;
  logger: Logger;
}

export interface UnfurlResult {
  unfurled: number;
  promptedConnect: boolean;
}

const CONNECT_PROMPT =
  ':link: Connect your GitHub account to preview private links — run `/github connect`.';

/** Compact Block Kit card for a resolved GitHub resource. */
export function renderUnfurlCard(item: RepoItem): Blocks {
  const ref = item.number !== undefined ? `#${item.number}` : item.sha ? item.sha.slice(0, 7) : '';
  const context: string[] = [`\`${item.repo}\``];
  if (item.state) context.push(item.state);
  if (item.author) context.push(`by ${item.author}`);
  return [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*<${item.url}|${item.repo} ${ref}>* ${item.title}` },
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: context.join(' · ') }] },
  ];
}

function cacheKey(tenantId: string, link: GithubLink): string {
  const ref = link.number !== undefined ? `#${link.number}` : (link.sha ?? '');
  return `unfurl:${tenantId}:${link.owner}/${link.repo}:${link.kind}:${ref}`;
}

async function fetchItem(
  reader: GithubReader,
  repo: string,
  link: GithubLink,
): Promise<RepoItem | 'not_found'> {
  if (link.kind === 'pull' && link.number !== undefined)
    return reader.getPullRequest(repo, link.number);
  if (link.kind === 'issue' && link.number !== undefined) return reader.getIssue(repo, link.number);
  if (link.kind === 'commit' && link.sha) return reader.getCommit(repo, link.sha);
  return 'not_found';
}

export async function handleLinkShared(
  payload: Record<string, unknown>,
  deps: UnfurlDeps,
): Promise<UnfurlResult> {
  const result: UnfurlResult = { unfurled: 0, promptedConnect: false };
  const teamId = str(payload['team_id']) ?? str(obj(payload['team'])?.['id']);
  const event = obj(payload['event']);
  const channel = str(event?.['channel']);
  const ts = str(event?.['message_ts']);
  const slackUserId = str(event?.['user']);
  const links = arr(event?.['links']);
  if (!teamId || !channel || !ts || !links) return result;

  const tenantId = await deps.resolveTenant(teamId);
  if (!tenantId) return result;

  const token = slackUserId ? await deps.userTokenFor(tenantId, slackUserId) : undefined;
  const reader = deps.readerFor(token);
  const ttl = deps.cacheTtlSeconds ?? 300;

  const unfurls: Record<string, Blocks> = {};
  let sawPrivate = false;

  for (const raw of links) {
    const url = str(obj(raw)?.['url']);
    if (!url) continue;
    const link = parseGithubUrl(url);
    if (!link || link.kind === 'repo') continue;

    const key = cacheKey(tenantId, link);
    const cached = await deps.cache.get(key);
    if (cached) {
      unfurls[url] = JSON.parse(cached) as Blocks;
      continue;
    }

    const item = await fetchItem(reader, `${link.owner}/${link.repo}`, link);
    if (item === 'not_found') {
      // Unlinked user + not visible ⇒ likely private: offer to connect, don't leak via install token.
      if (!token) sawPrivate = true;
      continue;
    }
    const blocks = renderUnfurlCard(item);
    unfurls[url] = blocks;
    await deps.cache.set(key, JSON.stringify(blocks), ttl);
  }

  const urls = Object.keys(unfurls);
  if (urls.length > 0) {
    const slack = await deps.slackFor(tenantId);
    await slack.unfurl(channel, ts, unfurls);
    result.unfurled = urls.length;
  }

  if (sawPrivate && slackUserId) {
    const slack = await deps.slackFor(tenantId);
    await slack.postEphemeral({ channel, user: slackUserId, text: CONNECT_PROMPT });
    result.promptedConnect = true;
  }

  return result;
}
