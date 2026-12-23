import { describe, it, expect } from 'vitest';
import { buildEnvelope, DEPLOY_ACTION_IDS } from '@ghsp/core';
import {
  extractDeployRequest,
  renderDeployRequest,
  handleDeployRequest,
  type DeployRequestDeps,
} from '../src/deploy-request.js';
import { fakeSlack, fakeLogger } from './helpers.js';

const TENANT = '11111111-1111-1111-1111-111111111111';

function envelope() {
  return buildEnvelope({
    source: 'github',
    type: 'deployment_protection_rule.requested',
    delivery_id: 'd-1',
    resource_key: 'deployment:acme/web#5',
    payload_ref: 'inline',
    tenant_id: TENANT,
  });
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'requested',
    environment: 'prod',
    deployment_callback_url:
      'https://api.github.com/repos/acme/web/actions/runs/99/deployment_protection_rule',
    deployment: { creator: { login: 'octocat' } },
    repository: { full_name: 'acme/web' },
    ...overrides,
  };
}

function makeDeps(overrides: Partial<DeployRequestDeps> = {}): {
  deps: DeployRequestDeps;
  created: { input: unknown }[];
  messages: { id: string; channelId: string; messageTs: string }[];
  slack: ReturnType<typeof fakeSlack>;
} {
  const created: { input: unknown }[] = [];
  const messages: { id: string; channelId: string; messageTs: string }[] = [];
  const slack = fakeSlack();
  const deps: DeployRequestDeps = {
    listSubscriptions: () => Promise.resolve([{ channelId: 'C1', filters: {} }]),
    createApproval: (_t, input) => {
      created.push({ input });
      return Promise.resolve({ id: 'appr-1' });
    },
    setApprovalMessage: (_t, id, channelId, messageTs) => {
      messages.push({ id, channelId, messageTs });
      return Promise.resolve();
    },
    slackFor: () => Promise.resolve(slack),
    windowSeconds: 3600,
    now: () => 1_700_000_000_000,
    logger: fakeLogger(),
    ...overrides,
  };
  return { deps, created, messages, slack };
}

describe('extractDeployRequest', () => {
  it('pulls repo, run id (from callback url), environment and requester', () => {
    expect(extractDeployRequest(payload())).toEqual({
      repo: 'acme/web',
      runId: 99,
      environment: 'prod',
      callbackUrl:
        'https://api.github.com/repos/acme/web/actions/runs/99/deployment_protection_rule',
      requesterLogin: 'octocat',
    });
  });

  it('returns undefined when the callback url has no run id', () => {
    expect(
      extractDeployRequest(payload({ deployment_callback_url: 'https://x/no-run' })),
    ).toBeUndefined();
  });
});

describe('renderDeployRequest', () => {
  it('renders Approve/Reject buttons carrying the approval id', () => {
    const r = renderDeployRequest(extractDeployRequest(payload())!, 'appr-1');
    const actions = r.blocks.find((b) => (b as { type?: string }).type === 'actions') as {
      elements: { action_id: string; value: string }[];
    };
    expect(actions.elements.map((e) => e.action_id)).toEqual([
      DEPLOY_ACTION_IDS.approve,
      DEPLOY_ACTION_IDS.reject,
    ]);
    expect(actions.elements.every((e) => e.value === 'appr-1')).toBe(true);
  });
});

describe('handleDeployRequest', () => {
  it('creates an approval and posts the request to the subscribed channel', async () => {
    const { deps, created, messages, slack } = makeDeps();
    const result = await handleDeployRequest(envelope(), payload(), deps);

    expect(result).toMatchObject({ posted: true, approvalId: 'appr-1' });
    expect(created).toHaveLength(1);
    expect((created[0]?.input as { expiresAt: Date }).expiresAt.getTime()).toBe(
      1_700_000_000_000 + 3600_000,
    );
    expect(slack.posts[0]?.channel).toBe('C1');
    expect(messages[0]).toMatchObject({ id: 'appr-1', channelId: 'C1' });
  });

  it('does nothing when no channel is subscribed', async () => {
    const { deps, created } = makeDeps({ listSubscriptions: () => Promise.resolve([]) });
    const result = await handleDeployRequest(envelope(), payload(), deps);
    expect(result).toMatchObject({ posted: false });
    expect(created).toHaveLength(0);
  });
});
