import { describe, it, expect } from 'vitest';
import { DEPLOY_ACTION_IDS } from '@ghsp/core';
import { GithubForbiddenError } from '@ghsp/github-client';
import type { DeployApprovalRow, ApproverRow } from '@ghsp/store';
import { handleDeployDecision, type DeployDeps } from '../src/deploy.js';
import { fakeSlack, fakeLogger, type FakeSlack } from './helpers.js';

function approval(overrides: Partial<DeployApprovalRow> = {}): DeployApprovalRow {
  return {
    id: 'appr-1',
    tenant_id: 'tenant-1',
    repo: 'acme/web',
    run_id: 99,
    environment: 'prod',
    callback_url: 'https://api.github.com/callback',
    requester_login: 'octocat',
    channel_id: 'C1',
    message_ts: 'ts-1',
    state: 'pending',
    decided_by: null,
    decided_at: null,
    expires_at: new Date(Date.now() + 3600_000),
    ...overrides,
  };
}

interface Harness {
  deps: DeployDeps;
  slack: FakeSlack;
  reviews: { repo: string; runId: number; state: string; comment: string }[];
  audits: { action: string; outcome: string }[];
  claims: number;
  reopens: number;
  responses: string[];
}

function makeDeps(input?: {
  tenantId?: string | undefined;
  row?: DeployApprovalRow | undefined;
  approvers?: ApproverRow[];
  actorGithubLogin?: string | undefined;
  claimOk?: boolean;
  reviewThrows?: unknown;
}): Harness {
  const slack = fakeSlack();
  const h: Harness = {
    slack,
    reviews: [],
    audits: [],
    claims: 0,
    reopens: 0,
    responses: [],
    deps: undefined as unknown as DeployDeps,
  };
  const row = input && 'row' in input ? input.row : approval();
  const claimOk = input?.claimOk ?? true;
  h.deps = {
    resolveTenant: () =>
      Promise.resolve(input && 'tenantId' in input ? input.tenantId : 'tenant-1'),
    getApproval: () => Promise.resolve(row),
    claimDecision: (_t, _id, state, decidedBy) => {
      h.claims += 1;
      if (!claimOk) return Promise.resolve(undefined);
      return Promise.resolve(approval({ state, decided_by: decidedBy }));
    },
    reopen: () => {
      h.reopens += 1;
      return Promise.resolve();
    },
    listApprovers: () =>
      Promise.resolve(input?.approvers ?? [{ environment: '', slack_user_id: 'U1' }]),
    userGithubLogin: () =>
      Promise.resolve(
        input && 'actorGithubLogin' in input ? input.actorGithubLogin : 'approver-login',
      ),
    reviewDeployment: (_t, repo, runId, review) => {
      if (input?.reviewThrows) return Promise.reject(input.reviewThrows);
      h.reviews.push({ repo, runId, state: review.state, comment: review.comment });
      return Promise.resolve();
    },
    appendAudit: (_t, entry) => {
      h.audits.push({ action: entry.action, outcome: entry.outcome });
      return Promise.resolve();
    },
    slackFor: () => Promise.resolve(slack),
    postResponse: (_url, text) => {
      h.responses.push(text);
      return Promise.resolve();
    },
    logger: fakeLogger(),
  };
  return h;
}

function click(actionId: string, approvalId = 'appr-1'): Record<string, unknown> {
  return {
    type: 'block_actions',
    team: { id: 'T1' },
    user: { id: 'U1' },
    response_url: 'https://hooks.slack/r',
    actions: [{ action_id: actionId, value: approvalId }],
  };
}

describe('handleDeployDecision', () => {
  it('an authorized approver approves: GitHub review, audit allowed, message updated', async () => {
    const h = makeDeps();
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.approve), h.deps, 'req-1');

    expect(result.outcome).toBe('approved');
    expect(h.reviews).toEqual([
      {
        repo: 'acme/web',
        runId: 99,
        state: 'approved',
        comment: 'Approved via Slack by approver-login',
      },
    ]);
    expect(h.audits).toEqual([{ action: 'deploy_approved', outcome: 'allowed' }]);
    expect(h.slack.updates[0]).toMatchObject({ channel: 'C1', ts: 'ts-1' });
    expect(h.responses[0]).toContain('Approved');
  });

  it('reject sends state=rejected', async () => {
    const h = makeDeps();
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.reject), h.deps);
    expect(result.outcome).toBe('rejected');
    expect(h.reviews[0]?.state).toBe('rejected');
  });

  it('refuses and audits an unlinked user, no GitHub call', async () => {
    const h = makeDeps({ actorGithubLogin: undefined });
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.approve), h.deps);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'unlinked' });
    expect(h.reviews).toEqual([]);
    expect(h.audits[0]?.outcome).toBe('refused');
    expect(h.responses[0]).toContain('/github connect');
    expect(h.claims).toBe(0);
  });

  it('refuses a non-approver', async () => {
    const h = makeDeps({ approvers: [{ environment: '', slack_user_id: 'someone-else' }] });
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.approve), h.deps);
    expect(result.outcome).toBe('refused');
    expect(h.reviews).toEqual([]);
    expect(h.audits[0]?.outcome).toBe('refused');
  });

  it('blocks the requester from approving their own deploy (SoD)', async () => {
    const h = makeDeps({ actorGithubLogin: 'octocat' }); // equals requester_login
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.approve), h.deps);
    expect(result.outcome).toBe('refused');
    expect(result.reason).toContain('your own');
    expect(h.reviews).toEqual([]);
  });

  it('surfaces a GitHub 403 and reopens the claim', async () => {
    const h = makeDeps({ reviewThrows: new GithubForbiddenError(403, 'not accessible') });
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.approve), h.deps);
    expect(result.outcome).toBe('error');
    expect(h.reopens).toBe(1);
    expect(h.audits[0]?.outcome).toBe('error');
    expect(h.responses[0]).toContain('not accessible');
  });

  it('is idempotent when the approval is already decided', async () => {
    const h = makeDeps({ row: approval({ state: 'approved' }) });
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.approve), h.deps);
    expect(result.outcome).toBe('ignored');
    expect(h.reviews).toEqual([]);
    expect(h.claims).toBe(0);
  });

  it('aborts without a GitHub call when the claim is lost (race)', async () => {
    const h = makeDeps({ claimOk: false });
    const result = await handleDeployDecision(click(DEPLOY_ACTION_IDS.approve), h.deps);
    expect(result.outcome).toBe('ignored');
    expect(h.reviews).toEqual([]);
    expect(h.claims).toBe(1);
  });
});
