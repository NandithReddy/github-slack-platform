import { DEPLOY_ACTION_IDS } from '@ghsp/core';
import { GithubForbiddenError } from '@ghsp/github-client';
import type { Logger } from '@ghsp/observability';
import type { SlackClient } from '@ghsp/slack-client';
import type { ApproverRow, DeployApprovalRow } from '@ghsp/store';
import { canApprove } from '@ghsp/store';
import { obj, str, arr } from './payload.js';
import type { AuditInput } from './deps.js';

/**
 * Deploy approve/reject (Flow D, ADR 0010). Authorize (linked + approver + not the requester, SoD),
 * then **claim** the pending record before calling GitHub so the review is sent at most once; on a
 * GitHub failure the claim is rolled back. The review uses the **installation** token (a GitHub App
 * reviews its own rule); the Slack approver identity is enforced here and recorded in the audit +
 * the GitHub comment.
 */

export interface DeployDeps {
  resolveTenant(teamId: string): Promise<string | undefined>;
  getApproval(tenantId: string, id: string): Promise<DeployApprovalRow | undefined>;
  /** Claim the pending record for a decision; `undefined` if it was no longer pending. */
  claimDecision(
    tenantId: string,
    id: string,
    state: 'approved' | 'rejected',
    decidedBy: string,
  ): Promise<DeployApprovalRow | undefined>;
  reopen(tenantId: string, id: string): Promise<void>;
  listApprovers(tenantId: string): Promise<ApproverRow[]>;
  /** The Slack user's linked GitHub login, or `undefined` if not linked. */
  userGithubLogin(tenantId: string, slackUserId: string): Promise<string | undefined>;
  reviewDeployment(
    tenantId: string,
    repo: string,
    runId: number,
    review: { environmentName: string; state: 'approved' | 'rejected'; comment: string },
  ): Promise<void>;
  appendAudit(tenantId: string, entry: AuditInput): Promise<void>;
  slackFor(tenantId: string): Promise<SlackClient>;
  postResponse(responseUrl: string, text: string): Promise<void>;
  logger: Logger;
}

export interface DeployResult {
  outcome: 'approved' | 'rejected' | 'refused' | 'error' | 'ignored';
  reason?: string | undefined;
}

const CONNECT_PROMPT =
  ':link: Connect your GitHub account to approve deployments — run `/github connect`.';

interface Parsed {
  teamId: string;
  userId: string;
  state: 'approved' | 'rejected';
  approvalId: string;
  responseUrl: string;
}

function parse(payload: Record<string, unknown>): Parsed | undefined {
  const first = obj(arr(payload['actions'])?.[0]);
  const actionId = str(first?.['action_id']);
  const approvalId = str(first?.['value']);
  if (!actionId || !approvalId) return undefined;
  if (actionId !== DEPLOY_ACTION_IDS.approve && actionId !== DEPLOY_ACTION_IDS.reject) {
    return undefined;
  }
  return {
    teamId: str(obj(payload['team'])?.['id']) ?? '',
    userId: str(obj(payload['user'])?.['id']) ?? '',
    state: actionId === DEPLOY_ACTION_IDS.approve ? 'approved' : 'rejected',
    approvalId,
    responseUrl: str(payload['response_url']) ?? '',
  };
}

function resultBlocks(label: string, state: 'approved' | 'rejected', userId: string): unknown[] {
  const verb = state === 'approved' ? ':white_check_mark: Approved' : ':no_entry: Rejected';
  return [
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `${verb} *${label}* by <@${userId}>` }],
    },
  ];
}

export async function handleDeployDecision(
  payload: Record<string, unknown>,
  deps: DeployDeps,
  requestId?: string,
): Promise<DeployResult> {
  const p = parse(payload);
  if (!p) return { outcome: 'ignored' };

  const tenantId = await deps.resolveTenant(p.teamId);
  if (!tenantId) {
    await deps.postResponse(p.responseUrl, ':warning: This workspace is not installed.');
    return { outcome: 'ignored' };
  }

  const approval = await deps.getApproval(tenantId, p.approvalId);
  if (!approval) {
    await deps.postResponse(p.responseUrl, ':warning: This approval is no longer available.');
    return { outcome: 'ignored' };
  }
  const label = `${approval.repo} → ${approval.environment}`;
  const audit = (outcome: 'allowed' | 'refused' | 'error'): Promise<void> =>
    deps.appendAudit(tenantId, {
      actor: p.userId,
      action: `deploy_${p.state}`,
      target: label,
      outcome,
      requestId,
    });

  if (approval.state !== 'pending') {
    await deps.postResponse(p.responseUrl, `:information_source: Already ${approval.state}.`);
    return { outcome: 'ignored', reason: approval.state };
  }

  // Must be linked (act as a real person + enable the SoD check).
  const actorGithubLogin = await deps.userGithubLogin(tenantId, p.userId);
  if (!actorGithubLogin) {
    await audit('refused');
    await deps.postResponse(p.responseUrl, CONNECT_PROMPT);
    return { outcome: 'refused', reason: 'unlinked' };
  }

  const approvers = await deps.listApprovers(tenantId);
  const decision = canApprove({
    approvers,
    environment: approval.environment,
    actorSlackId: p.userId,
    actorGithubLogin,
    requesterLogin: approval.requester_login ?? undefined,
  });
  if (!decision.allowed) {
    await audit('refused');
    await deps.postResponse(p.responseUrl, `:no_entry: ${decision.reason ?? 'not allowed'}`);
    return { outcome: 'refused', reason: decision.reason };
  }

  // Claim the decision before calling GitHub so the review is sent at most once.
  const claimed = await deps.claimDecision(tenantId, p.approvalId, p.state, p.userId);
  if (!claimed) {
    await deps.postResponse(p.responseUrl, ':information_source: Already decided.');
    return { outcome: 'ignored', reason: 'race' };
  }

  const comment = `${p.state === 'approved' ? 'Approved' : 'Rejected'} via Slack by ${actorGithubLogin}`;
  try {
    await deps.reviewDeployment(tenantId, approval.repo, approval.run_id, {
      environmentName: approval.environment,
      state: p.state,
      comment,
    });
  } catch (err) {
    await deps.reopen(tenantId, p.approvalId);
    if (err instanceof GithubForbiddenError) {
      await audit('error');
      await deps.postResponse(p.responseUrl, `:warning: GitHub: ${err.githubMessage}`);
      return { outcome: 'error', reason: err.githubMessage };
    }
    throw err;
  }

  await audit('allowed');
  if (approval.channel_id && approval.message_ts) {
    const slack = await deps.slackFor(tenantId);
    await slack.update({
      channel: approval.channel_id,
      ts: approval.message_ts,
      text: `${p.state === 'approved' ? 'Approved' : 'Rejected'} ${label}`,
      blocks: resultBlocks(label, p.state, p.userId),
    });
  }
  await deps.postResponse(
    p.responseUrl,
    `${p.state === 'approved' ? ':white_check_mark: Approved' : ':no_entry: Rejected'} ${label}.`,
  );
  return { outcome: p.state };
}
