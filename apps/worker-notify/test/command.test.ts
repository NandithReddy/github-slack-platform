import { describe, it, expect } from 'vitest';
import { SlackApiError } from '@ghsp/slack-client';
import {
  handleCommand,
  parseSlashCommand,
  type CommandDeps,
  type SlashCommand,
} from '../src/command.js';
import { fakeSlack, fakeLogger } from './helpers.js';

const TENANT = 'tenant-1';

interface Captured {
  created: { tenantId: string; channelId: string; repo: string; eventTypes: string[] }[];
  deleted: { channelId: string; repo: string }[];
  responses: string[];
}

function makeDeps(
  over: Partial<CommandDeps> = {},
  cap: Captured = { created: [], deleted: [], responses: [] },
): { deps: CommandDeps; cap: Captured; slack: ReturnType<typeof fakeSlack> } {
  const slack = fakeSlack();
  const deps: CommandDeps = {
    resolveTenant: () => Promise.resolve(TENANT),
    createSubscription: (tenantId, input) => {
      cap.created.push({ tenantId, ...input });
      return Promise.resolve();
    },
    deleteSubscription: (_t, input) => {
      cap.deleted.push(input);
      return Promise.resolve(true);
    },
    listChannelSubscriptions: () =>
      Promise.resolve([{ repo: 'acme/web', event_types: ['pull_request'] }]),
    slackFor: () => Promise.resolve(slack),
    postResponse: (_url, text) => {
      cap.responses.push(text);
      return Promise.resolve();
    },
    logger: fakeLogger(),
    ...over,
  };
  return { deps, cap, slack };
}

function cmd(text: string): SlashCommand {
  return { teamId: 'T1', channelId: 'C1', userId: 'U1', text, responseUrl: 'https://hooks/x' };
}

describe('parseSlashCommand', () => {
  it('reads the fields the gateway enqueues', () => {
    const form = new URLSearchParams({
      team_id: 'T1',
      channel_id: 'C1',
      user_id: 'U1',
      text: 'subscribe acme/web',
      response_url: 'https://hooks/x',
    });
    expect(parseSlashCommand(form)).toEqual({
      teamId: 'T1',
      channelId: 'C1',
      userId: 'U1',
      text: 'subscribe acme/web',
      responseUrl: 'https://hooks/x',
    });
  });
});

describe('handleCommand', () => {
  it('subscribe creates a subscription, self-joins, and confirms', async () => {
    const { deps, cap, slack } = makeDeps();
    await handleCommand(cmd('subscribe acme/web pull_request,issues'), deps);
    expect(cap.created).toEqual([
      {
        tenantId: TENANT,
        channelId: 'C1',
        repo: 'acme/web',
        eventTypes: ['pull_request', 'issues'],
      },
    ]);
    expect(slack.joins).toEqual(['C1']);
    expect(cap.responses[0]).toContain('Subscribed');
  });

  it('subscribe to a private channel still records but prompts to invite the bot (S2-4)', async () => {
    const slack = fakeSlack({
      joinConversation: () => {
        throw new SlackApiError('method_not_supported_for_channel_type', 'conversations.join');
      },
    });
    const { deps, cap } = makeDeps({ slackFor: () => Promise.resolve(slack) });
    await handleCommand(cmd('subscribe acme/web'), deps);
    expect(cap.created).toHaveLength(1);
    expect(cap.responses[0]).toContain('/invite');
  });

  it('rejects a malformed repo', async () => {
    const { deps, cap } = makeDeps();
    await handleCommand(cmd('subscribe not-a-repo'), deps);
    expect(cap.created).toHaveLength(0);
    expect(cap.responses[0]).toContain('owner/repo');
  });

  it('unsubscribe removes and confirms', async () => {
    const { deps, cap } = makeDeps();
    await handleCommand(cmd('unsubscribe acme/web'), deps);
    expect(cap.deleted).toEqual([{ channelId: 'C1', repo: 'acme/web' }]);
    expect(cap.responses[0]).toContain('Unsubscribed');
  });

  it('list shows channel subscriptions', async () => {
    const { deps, cap } = makeDeps();
    await handleCommand(cmd('list'), deps);
    expect(cap.responses[0]).toContain('acme/web');
  });

  it('unknown subcommand shows usage', async () => {
    const { deps, cap } = makeDeps();
    await handleCommand(cmd('wat'), deps);
    expect(cap.responses[0]).toContain('Usage');
  });

  it('reports when the workspace is not installed', async () => {
    const { deps, cap } = makeDeps({ resolveTenant: () => Promise.resolve(undefined) });
    await handleCommand(cmd('list'), deps);
    expect(cap.responses[0]).toContain('not installed');
  });
});
