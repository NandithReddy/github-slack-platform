import {
  ACTION_IDS,
  decodeActionTarget,
  COMMENT_MODAL_CALLBACK,
  COMMENT_INPUT_BLOCK,
  COMMENT_INPUT_ACTION,
  type ActionTarget,
} from '@ghsp/core';
import { evaluatePolicy } from '@ghsp/store';
import { GithubForbiddenError } from '@ghsp/github-client';
import { obj, str, arr } from './payload.js';
import type { ActionDeps } from './deps.js';

const CONNECT_PROMPT =
  ':link: Connect your GitHub account to act on pull requests from Slack — run `/github connect`.';

/** Map a Slack `action_id` to the short action name used for policy + audit. */
const ACTION_NAME: Record<string, 'approve' | 'merge' | 'rerun'> = {
  [ACTION_IDS.approve]: 'approve',
  [ACTION_IDS.merge]: 'merge',
  [ACTION_IDS.rerun]: 'rerun',
};

export interface ActionResult {
  outcome: 'allowed' | 'refused' | 'error' | 'ignored';
  action?: string | undefined;
  reason?: string | undefined;
}

interface ParsedAction {
  teamId: string;
  userId: string;
  actionId: string;
  responseUrl: string;
  target: ActionTarget | undefined;
  /** The clicked message's channel + ts, taken from the interaction payload container. */
  channelId: string | undefined;
  messageTs: string | undefined;
}

function parseBlockActions(payload: Record<string, unknown>): ParsedAction | undefined {
  const actions = arr(payload['actions']);
  const first = obj(actions?.[0]);
  const actionId = str(first?.['action_id']);
  if (!actionId) return undefined;
  const value = str(first?.['value']);
  const container = obj(payload['container']);
  return {
    teamId: str(obj(payload['team'])?.['id']) ?? '',
    userId: str(obj(payload['user'])?.['id']) ?? '',
    actionId,
    responseUrl: str(payload['response_url']) ?? '',
    target: value ? decodeActionTarget(value) : undefined,
    channelId: str(obj(payload['channel'])?.['id']) ?? str(container?.['channel_id']),
    messageTs: str(obj(payload['message'])?.['ts']) ?? str(container?.['message_ts']),
  };
}

function targetLabel(t: ActionTarget): string {
  if (t.prNumber !== undefined) return `${t.repo}#${t.prNumber}`;
  if (t.runId !== undefined) return `${t.repo} run ${t.runId}`;
  return t.repo;
}

const PAST_TENSE: Record<string, string> = {
  approve: 'Approved',
  merge: 'Merged',
  rerun: 'Re-ran',
  comment: 'Commented on',
};

/** Compact "result" blocks for the parent message after an action (buttons removed). */
function resultBlocks(label: string, action: string, userId: string): unknown[] {
  return [
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `:white_check_mark: ${PAST_TENSE[action] ?? action} *${label}* by <@${userId}>`,
        },
      ],
    },
  ];
}

/**
 * Handle a `block_actions` button (approve / merge / re-run). Resolves the Slack user to their
 * GitHub token and acts as that user; an unlinked user or a policy denial is refused and logged
 * (D-9). Every attempt writes an audit row.
 */
export async function handleInteraction(
  payload: Record<string, unknown>,
  deps: ActionDeps,
  requestId?: string,
): Promise<ActionResult> {
  const parsed = parseBlockActions(payload);
  if (!parsed) return { outcome: 'ignored' };

  const action = ACTION_NAME[parsed.actionId];
  if (!action || !parsed.target) return { outcome: 'ignored' };
  const target = parsed.target;

  // Validate the target carries what the action needs.
  if (action !== 'rerun' && target.prNumber === undefined) return { outcome: 'ignored' };
  if (action === 'rerun' && target.runId === undefined) return { outcome: 'ignored' };

  const tenantId = await deps.resolveTenant(parsed.teamId);
  if (!tenantId) {
    await deps.postResponse(parsed.responseUrl, ':warning: This workspace is not installed.');
    return { outcome: 'ignored' };
  }

  const label = targetLabel(target);
  const audit = (outcome: 'allowed' | 'refused' | 'error'): Promise<void> =>
    deps.appendAudit(tenantId, {
      actor: parsed.userId,
      action,
      target: label,
      outcome,
      requestId,
    });

  const token = await deps.userTokenFor(tenantId, parsed.userId);
  if (!token) {
    await audit('refused');
    await deps.postResponse(parsed.responseUrl, CONNECT_PROMPT);
    return { outcome: 'refused', reason: 'unlinked' };
  }

  const decision = evaluatePolicy(await deps.getPolicy(tenantId), { repo: target.repo, action });
  if (!decision.allowed) {
    await audit('refused');
    await deps.postResponse(parsed.responseUrl, `:no_entry: ${decision.reason ?? 'not allowed'}`);
    return { outcome: 'refused', reason: decision.reason };
  }

  const gh = deps.githubActionsFor(token);
  try {
    if (action === 'approve' && target.prNumber !== undefined) {
      await gh.approvePullRequest(target.repo, target.prNumber);
    } else if (action === 'merge' && target.prNumber !== undefined) {
      await gh.mergePullRequest(target.repo, target.prNumber);
    } else if (action === 'rerun' && target.runId !== undefined) {
      await gh.rerunWorkflow(target.repo, target.runId);
    }
  } catch (err) {
    if (err instanceof GithubForbiddenError) {
      await audit('error');
      await deps.postResponse(parsed.responseUrl, `:warning: GitHub: ${err.githubMessage}`);
      return { outcome: 'error', reason: err.githubMessage };
    }
    throw err;
  }

  await audit('allowed');

  // Update the originating message (buttons removed, result shown). The channel + ts come from the
  // interaction payload (the ts is only known once the message was posted). The authoritative state
  // render follows from the resulting webhook via the notify pipeline (ADR 0007).
  const channelId = parsed.channelId ?? target.channelId;
  const messageTs = parsed.messageTs ?? target.messageTs;
  if (channelId && messageTs) {
    const slack = await deps.slackFor(tenantId);
    await slack.update({
      channel: channelId,
      ts: messageTs,
      text: `${PAST_TENSE[action] ?? action} ${label}`,
      blocks: resultBlocks(label, action, parsed.userId),
    });
  }
  await deps.postResponse(
    parsed.responseUrl,
    `:white_check_mark: ${PAST_TENSE[action] ?? action} ${label}.`,
  );
  return { outcome: 'allowed', action };
}

/**
 * Handle the Comment modal submission (`view_submission`). The gateway already acked (closing the
 * modal); here we create the comment as the linked user and confirm ephemerally.
 */
export async function handleViewSubmission(
  payload: Record<string, unknown>,
  deps: ActionDeps,
  requestId?: string,
): Promise<ActionResult> {
  const view = obj(payload['view']);
  if (!view || str(view['callback_id']) !== COMMENT_MODAL_CALLBACK) return { outcome: 'ignored' };

  const target = decodeActionTarget(str(view['private_metadata']) ?? '');
  if (!target || target.prNumber === undefined) return { outcome: 'ignored' };

  const values = obj(obj(view['state'])?.['values']);
  const field = obj(obj(values?.[COMMENT_INPUT_BLOCK])?.[COMMENT_INPUT_ACTION]);
  const body = str(field?.['value'])?.trim();
  const userId = str(obj(payload['user'])?.['id']) ?? '';
  const teamId = str(obj(payload['team'])?.['id']) ?? '';

  const tenantId = await deps.resolveTenant(teamId);
  if (!tenantId) return { outcome: 'ignored' };

  const label = targetLabel(target);
  const audit = (outcome: 'allowed' | 'refused' | 'error'): Promise<void> =>
    deps.appendAudit(tenantId, {
      actor: userId,
      action: 'comment',
      target: label,
      outcome,
      requestId,
    });

  const ephemeral = async (text: string): Promise<void> => {
    if (!target.channelId) return;
    const slack = await deps.slackFor(tenantId);
    await slack.postEphemeral({ channel: target.channelId, user: userId, text });
  };

  const token = await deps.userTokenFor(tenantId, userId);
  if (!token) {
    await audit('refused');
    await ephemeral(CONNECT_PROMPT);
    return { outcome: 'refused', reason: 'unlinked' };
  }

  const decision = evaluatePolicy(await deps.getPolicy(tenantId), {
    repo: target.repo,
    action: 'comment',
  });
  if (!decision.allowed) {
    await audit('refused');
    await ephemeral(`:no_entry: ${decision.reason ?? 'not allowed'}`);
    return { outcome: 'refused', reason: decision.reason };
  }

  if (!body) {
    await audit('refused');
    await ephemeral(':warning: Empty comment.');
    return { outcome: 'refused', reason: 'empty' };
  }

  try {
    await deps.githubActionsFor(token).createIssueComment(target.repo, target.prNumber, body);
  } catch (err) {
    if (err instanceof GithubForbiddenError) {
      await audit('error');
      await ephemeral(`:warning: GitHub: ${err.githubMessage}`);
      return { outcome: 'error', reason: err.githubMessage };
    }
    throw err;
  }

  await audit('allowed');
  await ephemeral(`:speech_balloon: Comment added to ${label}.`);
  return { outcome: 'allowed', action: 'comment' };
}
