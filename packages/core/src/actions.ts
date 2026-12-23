/**
 * Slack action contract (phase 4). Shared by the message renderer (buttons), the gateway (modal
 * open), and `worker-actions` (parse + execute), so the `action_id`s, the target codec and the
 * modal shape live in one place.
 */

export const ACTION_IDS = {
  approve: 'gh_approve',
  merge: 'gh_merge',
  comment: 'gh_comment',
  rerun: 'gh_rerun',
} as const;

export type ActionId = (typeof ACTION_IDS)[keyof typeof ACTION_IDS];

/**
 * Deploy-approval buttons (phase 5, Flow D). The button `value` carries only the opaque
 * `approvalId` (a `deploy_approval` row id); everything GitHub-authoritative — repo, run id,
 * environment, callback — is read from that row, never trusted from the client.
 */
export const DEPLOY_ACTION_IDS = {
  approve: 'gh_deploy_approve',
  reject: 'gh_deploy_reject',
} as const;

export type DeployActionId = (typeof DEPLOY_ACTION_IDS)[keyof typeof DEPLOY_ACTION_IDS];

export function isDeployActionId(value: string): value is DeployActionId {
  return value === DEPLOY_ACTION_IDS.approve || value === DEPLOY_ACTION_IDS.reject;
}

export const ACTION_ID_VALUES: readonly ActionId[] = Object.values(ACTION_IDS);

export function isActionId(value: string): value is ActionId {
  return (ACTION_ID_VALUES as readonly string[]).includes(value);
}

/** The Comment modal's callback and input ids. */
export const COMMENT_MODAL_CALLBACK = 'gh_comment_modal';
export const COMMENT_INPUT_BLOCK = 'gh_comment_block';
export const COMMENT_INPUT_ACTION = 'gh_comment_input';

/**
 * What an action operates on, encoded into a button `value` or a modal's `private_metadata` so it
 * survives the round trip to Slack and back. `channelId`/`messageTs` let the worker update the
 * originating message or reply ephemerally.
 */
export interface ActionTarget {
  repo: string;
  prNumber?: number | undefined;
  runId?: number | undefined;
  channelId?: string | undefined;
  messageTs?: string | undefined;
}

const REPO_RE = /^[^/\s]+\/[^/\s]+$/;

export function encodeActionTarget(target: ActionTarget): string {
  return JSON.stringify(target);
}

export function decodeActionTarget(value: string): ActionTarget | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const o = parsed as Record<string, unknown>;
  const repo = o['repo'];
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) return undefined;

  const target: ActionTarget = { repo };
  if (typeof o['prNumber'] === 'number') target.prNumber = o['prNumber'];
  if (typeof o['runId'] === 'number') target.runId = o['runId'];
  if (typeof o['channelId'] === 'string') target.channelId = o['channelId'];
  if (typeof o['messageTs'] === 'string') target.messageTs = o['messageTs'];
  return target;
}

/** Build the Comment modal view; `private_metadata` carries the target to the submission. */
export function buildCommentModalView(target: ActionTarget): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: COMMENT_MODAL_CALLBACK,
    private_metadata: encodeActionTarget(target),
    title: { type: 'plain_text', text: 'Comment on PR' },
    submit: { type: 'plain_text', text: 'Comment' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: COMMENT_INPUT_BLOCK,
        label: { type: 'plain_text', text: `Comment on ${target.repo}#${target.prNumber ?? ''}` },
        element: {
          type: 'plain_text_input',
          action_id: COMMENT_INPUT_ACTION,
          multiline: true,
        },
      },
    ],
  };
}
