import type { Logger } from '@ghsp/observability';
import { type SlackClient, isMembershipError } from '@ghsp/slack-client';

/**
 * `/github subscribe|unsubscribe|list` processing (phase-3 plan task 8). Slash commands are acked
 * fast at the gateway and processed here off the interactive queue; the result is sent back via the
 * command's `response_url` (ephemeral). On `subscribe` to a channel the bot is not in, it self-joins
 * public channels and prompts to invite the bot for private ones (REVIEW S2-4).
 */
export interface SlashCommand {
  teamId: string;
  channelId: string;
  userId: string;
  /** The text after the command, e.g. `subscribe acme/web pull_request,issues`. */
  text: string;
  responseUrl: string;
}

export interface CommandDeps {
  resolveTenant(teamId: string): Promise<string | undefined>;
  createSubscription(
    tenantId: string,
    input: { channelId: string; repo: string; eventTypes: string[] },
  ): Promise<void>;
  deleteSubscription(
    tenantId: string,
    input: { channelId: string; repo: string },
  ): Promise<boolean>;
  listChannelSubscriptions(
    tenantId: string,
    channelId: string,
  ): Promise<{ repo: string; event_types: string[] }[]>;
  slackFor(tenantId: string): Promise<SlackClient>;
  /** Reply to the command's `response_url`; needs no bot token, so it works even when uninstalled. */
  postResponse(responseUrl: string, text: string): Promise<void>;
  logger: Logger;
}

const USAGE =
  'Usage: `/github subscribe <owner/repo> [event1,event2]` · ' +
  '`/github unsubscribe <owner/repo>` · `/github list`';

const REPO_RE = /^[^/\s]+\/[^/\s]+$/;

/** Parse the gateway's enqueued slash-command form body into a `SlashCommand`. */
export function parseSlashCommand(form: URLSearchParams): SlashCommand {
  return {
    teamId: form.get('team_id') ?? '',
    channelId: form.get('channel_id') ?? '',
    userId: form.get('user_id') ?? '',
    text: form.get('text') ?? '',
    responseUrl: form.get('response_url') ?? '',
  };
}

export async function handleCommand(cmd: SlashCommand, deps: CommandDeps): Promise<void> {
  const tenantId = await deps.resolveTenant(cmd.teamId);
  if (!tenantId) {
    await reply(deps, cmd, ':warning: This workspace is not installed. Reinstall the GitHub app.');
    return;
  }

  const parts = cmd.text.trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? '').toLowerCase();

  if (sub === 'subscribe') {
    await handleSubscribe(tenantId, cmd, parts, deps);
    return;
  }
  if (sub === 'unsubscribe') {
    await handleUnsubscribe(tenantId, cmd, parts, deps);
    return;
  }
  if (sub === 'list') {
    await handleList(tenantId, cmd, deps);
    return;
  }
  await reply(deps, cmd, USAGE);
}

async function handleSubscribe(
  tenantId: string,
  cmd: SlashCommand,
  parts: string[],
  deps: CommandDeps,
): Promise<void> {
  const repo = parts[1];
  if (!repo || !REPO_RE.test(repo)) {
    await reply(deps, cmd, `:warning: Expected an \`owner/repo\`. ${USAGE}`);
    return;
  }
  const eventTypes = (parts[2] ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);

  await deps.createSubscription(tenantId, { channelId: cmd.channelId, repo, eventTypes });

  const membership = await ensureMembership(tenantId, cmd.channelId, deps);
  const scope = eventTypes.length > 0 ? eventTypes.join(', ') : 'all events';
  const base = `:white_check_mark: Subscribed <#${cmd.channelId}> to *${repo}* (${scope}).`;
  await reply(
    deps,
    cmd,
    membership === 'needs_invite'
      ? `${base}\n:warning: I'm not in this channel — please \`/invite\` the GitHub app here so I can post.`
      : base,
  );
}

async function handleUnsubscribe(
  tenantId: string,
  cmd: SlashCommand,
  parts: string[],
  deps: CommandDeps,
): Promise<void> {
  const repo = parts[1];
  if (!repo || !REPO_RE.test(repo)) {
    await reply(deps, cmd, `:warning: Expected an \`owner/repo\`. ${USAGE}`);
    return;
  }
  const removed = await deps.deleteSubscription(tenantId, { channelId: cmd.channelId, repo });
  await reply(
    deps,
    cmd,
    removed
      ? `:white_check_mark: Unsubscribed <#${cmd.channelId}> from *${repo}*.`
      : `:information_source: No subscription to *${repo}* in this channel.`,
  );
}

async function handleList(tenantId: string, cmd: SlashCommand, deps: CommandDeps): Promise<void> {
  const subs = await deps.listChannelSubscriptions(tenantId, cmd.channelId);
  if (subs.length === 0) {
    await reply(deps, cmd, ':information_source: No subscriptions in this channel.');
    return;
  }
  const lines = subs.map((s) => {
    const scope = s.event_types.length > 0 ? s.event_types.join(', ') : 'all events';
    return `• *${s.repo}* — ${scope}`;
  });
  await reply(deps, cmd, `Subscriptions in <#${cmd.channelId}>:\n${lines.join('\n')}`);
}

/** Self-join public channels; report `needs_invite` for private/unreachable ones (S2-4). */
async function ensureMembership(
  tenantId: string,
  channelId: string,
  deps: CommandDeps,
): Promise<'ok' | 'needs_invite'> {
  const slack = await deps.slackFor(tenantId);
  try {
    await slack.joinConversation(channelId);
    return 'ok';
  } catch (err) {
    if (isMembershipError(err)) return 'needs_invite';
    throw err;
  }
}

async function reply(deps: CommandDeps, cmd: SlashCommand, text: string): Promise<void> {
  if (!cmd.responseUrl) return;
  await deps.postResponse(cmd.responseUrl, text);
}
