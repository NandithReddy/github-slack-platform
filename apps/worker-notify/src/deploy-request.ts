import type { EventEnvelope } from '@ghsp/core';
import { DEPLOY_ACTION_IDS } from '@ghsp/core';
import type { Logger } from '@ghsp/observability';
import type { SlackClient } from '@ghsp/slack-client';
import type { MatchedSubscription } from './deps.js';
import { obj, str } from './payload.js';

/**
 * Flow D step 1–2 (ADR 0010): a `deployment_protection_rule` request becomes a pending
 * `deploy_approval` plus a Slack approval message with Approve / Reject buttons. The approve/reject
 * decision itself is a Slack interaction handled by `worker-actions`. This stays in `worker-notify`
 * because it is a GitHub-event → Slack-message transform, like the rest of the notify pipeline.
 */

export interface DeployRequest {
  repo: string;
  runId: number;
  environment: string;
  callbackUrl: string;
  requesterLogin: string | undefined;
}

export interface DeployRequestDeps {
  listSubscriptions(
    tenantId: string,
    repo: string,
    eventType: string,
  ): Promise<MatchedSubscription[]>;
  createApproval(
    tenantId: string,
    input: {
      repo: string;
      runId: number;
      environment: string;
      callbackUrl: string;
      requesterLogin: string | undefined;
      expiresAt: Date;
    },
  ): Promise<{ id: string }>;
  setApprovalMessage(
    tenantId: string,
    id: string,
    channelId: string,
    messageTs: string,
  ): Promise<void>;
  slackFor(tenantId: string): Promise<SlackClient>;
  windowSeconds: number;
  now?: (() => number) | undefined;
  logger: Logger;
}

/** Parse the fields we need from a `deployment_protection_rule` payload; `undefined` if unusable. */
export function extractDeployRequest(payload: Record<string, unknown>): DeployRequest | undefined {
  const repo = str(obj(payload['repository'])?.['full_name']);
  const environment = str(payload['environment']);
  const callbackUrl = str(payload['deployment_callback_url']);
  if (!repo || !environment || !callbackUrl) return undefined;

  // The run id lives in the callback URL: …/actions/runs/{run_id}/deployment_protection_rule.
  const match = /\/actions\/runs\/(\d+)\//.exec(callbackUrl);
  if (!match) return undefined;
  const runId = Number(match[1]);

  const requesterLogin =
    str(obj(obj(payload['deployment'])?.['creator'])?.['login']) ??
    str(obj(payload['sender'])?.['login']);

  return { repo, runId, environment, callbackUrl, requesterLogin };
}

/** The approval request message (Approve = primary, Reject = danger); `value` is the approval id. */
export function renderDeployRequest(
  req: DeployRequest,
  approvalId: string,
): { text: string; blocks: unknown[] } {
  const who = req.requesterLogin ? ` requested by *${req.requesterLogin}*` : '';
  const text = `Deployment approval needed: ${req.repo} → ${req.environment}`;
  return {
    text,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:rocket: *Deploy approval* — \`${req.repo}\` → *${req.environment}*${who}`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: DEPLOY_ACTION_IDS.approve,
            text: { type: 'plain_text', text: 'Approve' },
            style: 'primary',
            value: approvalId,
          },
          {
            type: 'button',
            action_id: DEPLOY_ACTION_IDS.reject,
            text: { type: 'plain_text', text: 'Reject' },
            style: 'danger',
            value: approvalId,
          },
        ],
      },
    ],
  };
}

export interface DeployRequestResult {
  posted: boolean;
  approvalId?: string;
  reason?: string;
}

export async function handleDeployRequest(
  envelope: EventEnvelope,
  payload: Record<string, unknown>,
  deps: DeployRequestDeps,
): Promise<DeployRequestResult> {
  if (envelope.tenant_id === null) return { posted: false, reason: 'no tenant' };
  const req = extractDeployRequest(payload);
  if (!req) return { posted: false, reason: 'unparseable' };

  const tenantId = envelope.tenant_id;
  const subs = await deps.listSubscriptions(tenantId, req.repo, 'deployment_protection_rule');
  const channel = subs[0]?.channelId;
  if (!channel) return { posted: false, reason: 'no subscribed channel' };

  const nowMs = deps.now?.() ?? Date.now();
  const expiresAt = new Date(nowMs + deps.windowSeconds * 1000);
  const approval = await deps.createApproval(tenantId, { ...req, expiresAt });

  const rendered = renderDeployRequest(req, approval.id);
  const slack = await deps.slackFor(tenantId);
  const posted = await slack.postMessage({ channel, text: rendered.text, blocks: rendered.blocks });
  await deps.setApprovalMessage(tenantId, approval.id, posted.channel, posted.ts);

  deps.logger.info(
    {
      request_id: envelope.request_id,
      repo: req.repo,
      environment: req.environment,
      approval: approval.id,
    },
    'deploy approval requested',
  );
  return { posted: true, approvalId: approval.id };
}
