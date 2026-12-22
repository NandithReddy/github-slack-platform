import { describe, it, expect } from 'vitest';
import {
  ACTION_IDS,
  isActionId,
  encodeActionTarget,
  decodeActionTarget,
  buildCommentModalView,
  COMMENT_MODAL_CALLBACK,
  COMMENT_INPUT_ACTION,
} from '../src/actions.js';

describe('action ids', () => {
  it('recognizes known action ids', () => {
    expect(isActionId(ACTION_IDS.approve)).toBe(true);
    expect(isActionId('gh_merge')).toBe(true);
    expect(isActionId('something_else')).toBe(false);
  });
});

describe('action target codec', () => {
  it('round-trips a target', () => {
    const t = { repo: 'acme/web', prNumber: 42, channelId: 'C1', messageTs: '1.2' };
    expect(decodeActionTarget(encodeActionTarget(t))).toEqual(t);
  });

  it('rejects malformed JSON or a missing/invalid repo', () => {
    expect(decodeActionTarget('not json')).toBeUndefined();
    expect(decodeActionTarget('{}')).toBeUndefined();
    expect(decodeActionTarget(JSON.stringify({ repo: 'no-slash' }))).toBeUndefined();
  });

  it('keeps only known typed fields', () => {
    const decoded = decodeActionTarget(JSON.stringify({ repo: 'a/b', prNumber: 1, junk: 'x' }));
    expect(decoded).toEqual({ repo: 'a/b', prNumber: 1 });
  });
});

describe('comment modal view', () => {
  it('carries the target in private_metadata and uses the comment callback/input ids', () => {
    const view = buildCommentModalView({ repo: 'acme/web', prNumber: 42, channelId: 'C1' });
    expect(view['callback_id']).toBe(COMMENT_MODAL_CALLBACK);
    expect(decodeActionTarget(view['private_metadata'] as string)).toMatchObject({
      repo: 'acme/web',
      prNumber: 42,
      channelId: 'C1',
    });
    expect(JSON.stringify(view)).toContain(COMMENT_INPUT_ACTION);
  });
});
