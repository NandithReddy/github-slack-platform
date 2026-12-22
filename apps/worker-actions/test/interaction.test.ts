import { describe, it, expect } from 'vitest';
import {
  ACTION_IDS,
  encodeActionTarget,
  COMMENT_MODAL_CALLBACK,
  COMMENT_INPUT_BLOCK,
  COMMENT_INPUT_ACTION,
  type ActionTarget,
} from '@ghsp/core';
import { GithubForbiddenError } from '@ghsp/github-client';
import { handleInteraction, handleViewSubmission } from '../src/interaction.js';
import { makeActionDeps, fakeGithub } from './helpers.js';

const TARGET: ActionTarget = {
  repo: 'acme/web',
  prNumber: 42,
  channelId: 'C1',
  messageTs: 'ts-100',
};

function blockActions(actionId: string, target: ActionTarget): Record<string, unknown> {
  return {
    type: 'block_actions',
    team: { id: 'T1' },
    user: { id: 'U1' },
    response_url: 'https://hooks.slack.test/r',
    actions: [{ action_id: actionId, value: encodeActionTarget(target) }],
  };
}

describe('handleInteraction (block_actions)', () => {
  it('a linked user acts as themselves on GitHub and the attempt is audited allowed', async () => {
    const { deps, state } = makeActionDeps({ token: 'ghu_abc' });
    const result = await handleInteraction(blockActions(ACTION_IDS.approve, TARGET), deps, 'req-1');

    expect(result.outcome).toBe('allowed');
    expect(state.github.calls).toEqual([
      { method: 'approve', repo: 'acme/web', ref: 42, body: undefined },
    ]);
    expect(state.audits).toEqual([
      {
        tenantId: 'tenant-1',
        actor: 'U1',
        action: 'approve',
        target: 'acme/web#42',
        outcome: 'allowed',
        requestId: 'req-1',
      },
    ]);
  });

  it('updates the originating message (buttons removed) and confirms via response_url', async () => {
    const { deps, state } = makeActionDeps({ token: 'ghu_abc' });
    await handleInteraction(blockActions(ACTION_IDS.merge, TARGET), deps, 'req-2');

    expect(state.github.calls[0]?.method).toBe('merge');
    expect(state.slack.updates).toEqual([
      { channel: 'C1', ts: 'ts-100', text: 'Merged acme/web#42' },
    ]);
    expect(state.responses[0]?.text).toContain('Merged acme/web#42');
  });

  it('refuses and audits an unlinked user, prompting them to connect (D-9)', async () => {
    const { deps, state } = makeActionDeps({ token: undefined });
    const result = await handleInteraction(blockActions(ACTION_IDS.approve, TARGET), deps, 'req-3');

    expect(result).toEqual({ outcome: 'refused', reason: 'unlinked' });
    expect(state.github.calls).toEqual([]);
    expect(state.audits[0]?.outcome).toBe('refused');
    expect(state.responses[0]?.text).toContain('/github connect');
  });

  it('refuses and audits a policy-denied action', async () => {
    const { deps, state } = makeActionDeps({
      token: 'ghu_abc',
      policy: {
        tenant_id: 'tenant-1',
        allowed_repos: ['acme/other'],
        allowed_actions: [],
      },
    });
    const result = await handleInteraction(blockActions(ACTION_IDS.merge, TARGET), deps, 'req-4');

    expect(result.outcome).toBe('refused');
    expect(state.github.calls).toEqual([]);
    expect(state.audits[0]?.outcome).toBe('refused');
    expect(state.slack.updates).toEqual([]);
  });

  it('surfaces and audits a GitHub 403 as an error without updating the message', async () => {
    const github = fakeGithub(
      new GithubForbiddenError(403, 'Resource not accessible by integration'),
    );
    const { deps, state } = makeActionDeps({ token: 'ghu_abc', github });
    const result = await handleInteraction(blockActions(ACTION_IDS.approve, TARGET), deps, 'req-5');

    expect(result.outcome).toBe('error');
    expect(state.audits[0]?.outcome).toBe('error');
    expect(state.responses[0]?.text).toContain('Resource not accessible by integration');
    expect(state.slack.updates).toEqual([]);
  });

  it('ignores an uninstalled workspace', async () => {
    const { deps, state } = makeActionDeps({ tenantId: undefined });
    const result = await handleInteraction(blockActions(ACTION_IDS.approve, TARGET), deps);

    expect(result.outcome).toBe('ignored');
    expect(state.audits).toEqual([]);
  });
});

describe('handleViewSubmission (comment modal)', () => {
  function viewSubmission(target: ActionTarget, body: string): Record<string, unknown> {
    return {
      type: 'view_submission',
      team: { id: 'T1' },
      user: { id: 'U1' },
      view: {
        callback_id: COMMENT_MODAL_CALLBACK,
        private_metadata: encodeActionTarget(target),
        state: {
          values: {
            [COMMENT_INPUT_BLOCK]: {
              [COMMENT_INPUT_ACTION]: { value: body },
            },
          },
        },
      },
    };
  }

  it('creates the comment as the linked user and confirms ephemerally', async () => {
    const { deps, state } = makeActionDeps({ token: 'ghu_abc' });
    const result = await handleViewSubmission(viewSubmission(TARGET, 'ship it'), deps, 'req-6');

    expect(result.outcome).toBe('allowed');
    expect(state.github.calls).toEqual([
      { method: 'comment', repo: 'acme/web', ref: 42, body: 'ship it' },
    ]);
    expect(state.audits[0]).toMatchObject({ action: 'comment', outcome: 'allowed' });
    expect(state.slack.ephemerals[0]?.text).toContain('Comment added');
  });

  it('refuses an empty comment', async () => {
    const { deps, state } = makeActionDeps({ token: 'ghu_abc' });
    const result = await handleViewSubmission(viewSubmission(TARGET, '   '), deps);

    expect(result).toMatchObject({ outcome: 'refused', reason: 'empty' });
    expect(state.github.calls).toEqual([]);
  });

  it('refuses and prompts an unlinked user to connect', async () => {
    const { deps, state } = makeActionDeps({ token: undefined });
    const result = await handleViewSubmission(viewSubmission(TARGET, 'hello'), deps);

    expect(result.outcome).toBe('refused');
    expect(state.slack.ephemerals[0]?.text).toContain('/github connect');
  });
});
