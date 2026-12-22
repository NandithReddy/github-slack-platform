import { ACTION_IDS, encodeActionTarget } from '@ghsp/core';
import type { PrState, PrStatus } from './github-payload.js';

/**
 * Pure Block Kit rendering from current PR state (ARCHITECTURE §4 step 4). Deterministic: the same
 * state always renders the same blocks, which is what makes `chat.update` safe and the pipeline
 * testable. No network, no Slack types — blocks are plain JSON.
 */

const STATUS_LABEL: Record<PrStatus, string> = {
  draft: ':memo: Draft',
  open: ':large_green_circle: Open',
  approved: ':white_check_mark: Approved',
  changes_requested: ':x: Changes requested',
  merged: ':twisted_rightwards_arrows: Merged',
  closed: ':no_entry: Closed',
};

export interface RenderedMessage {
  /** Fallback/notification text (required by Slack even when blocks are present). */
  text: string;
  blocks: unknown[];
}

/** PR states that still accept actions — terminal states (merged/closed) show no buttons. */
const ACTIONABLE: Record<PrStatus, boolean> = {
  draft: true,
  open: true,
  approved: true,
  changes_requested: true,
  merged: false,
  closed: false,
};

/**
 * Action buttons (approve / merge / comment) for an open PR (ADR 0009). `channelId` is baked into
 * each button's `value` so the worker can reply ephemerally and find the message; the message `ts`
 * is read from the interaction payload at click time (unknown until the message is posted). Merge is
 * hidden on drafts. Returns `undefined` when no buttons apply.
 */
function actionButtons(pr: PrState, channelId: string): Record<string, unknown> | undefined {
  if (!ACTIONABLE[pr.status]) return undefined;
  const value = encodeActionTarget({ repo: pr.fullName, prNumber: pr.number, channelId });
  const button = (actionId: string, text: string, style?: 'primary'): Record<string, unknown> => ({
    type: 'button',
    action_id: actionId,
    text: { type: 'plain_text', text },
    value,
    ...(style ? { style } : {}),
  });

  const elements: Record<string, unknown>[] = [];
  if (pr.status !== 'draft') {
    elements.push(button(ACTION_IDS.approve, 'Approve', 'primary'));
    elements.push(button(ACTION_IDS.merge, 'Merge'));
  }
  elements.push(button(ACTION_IDS.comment, 'Comment'));
  return { type: 'actions', elements };
}

export function renderPullRequest(pr: PrState, channelId?: string): RenderedMessage {
  const status = STATUS_LABEL[pr.status];
  const text = `${pr.fullName} #${pr.number} — ${pr.title} (${pr.status})`;

  const contextParts = [`by ${pr.author}`, `\`${pr.baseRef || 'default'}\``];
  if (pr.labels.length > 0) contextParts.push(pr.labels.map((l) => `\`${l}\``).join(' '));

  const blocks: unknown[] = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*<${pr.url}|${pr.fullName}#${pr.number}>* ${pr.title}`,
      },
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `${status} · ${contextParts.join(' · ')}` }],
    },
  ];

  const actions = channelId ? actionButtons(pr, channelId) : undefined;
  if (actions) blocks.push(actions);

  return { text, blocks };
}

/**
 * A short threaded reply for events that warrant one (ARCHITECTURE §4 step 5): a review decision or
 * a merge/close. Returns `undefined` when the event does not warrant a reply (the parent edit is
 * enough), keeping the thread to one updating message plus meaningful milestones.
 */
export function renderReply(pr: PrState, eventType: string): RenderedMessage | undefined {
  if (eventType.startsWith('pull_request_review')) {
    if (pr.status === 'approved')
      return { text: `:white_check_mark: Approved by ${pr.author}`, blocks: [] };
    if (pr.status === 'changes_requested') {
      return { text: `:x: Changes requested by ${pr.author}`, blocks: [] };
    }
    return undefined;
  }
  if (pr.status === 'merged') return { text: ':twisted_rightwards_arrows: Merged', blocks: [] };
  if (eventType === 'pull_request.closed' && pr.status === 'closed') {
    return { text: ':no_entry: Closed without merging', blocks: [] };
  }
  return undefined;
}
