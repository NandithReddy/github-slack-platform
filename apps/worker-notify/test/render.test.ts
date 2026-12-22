import { describe, it, expect } from 'vitest';
import { renderPullRequest, renderReply } from '../src/render.js';
import { extractPullRequest } from '../src/github-payload.js';
import { prEvent } from './helpers.js';

function state(opts: Parameters<typeof prEvent>[0]) {
  const { payload, envelope } = prEvent(opts);
  const pr = extractPullRequest(payload, envelope.type);
  if (!pr) throw new Error('expected PR');
  return pr;
}

describe('renderPullRequest (state-based)', () => {
  it('renders an Open PR deterministically with a title link', () => {
    const r = renderPullRequest(state({ type: 'pull_request.opened' }));
    expect(r.text).toBe('acme/web #42 — Add widget (open)');
    expect(JSON.stringify(r.blocks)).toContain('https://github.com/acme/web/pull/42');
    expect(JSON.stringify(r.blocks)).toContain('Open');
  });

  it('reflects approved and merged states', () => {
    expect(
      renderPullRequest(state({ type: 'pull_request_review.submitted', reviewState: 'approved' }))
        .text,
    ).toContain('approved');
    const merged = renderPullRequest(
      state({ type: 'pull_request.closed', merged: true, mergedAt: '2026-01-02T00:00:00Z' }),
    );
    expect(merged.text).toContain('merged');
    expect(JSON.stringify(merged.blocks)).toContain('Merged');
  });

  it('shows labels and base branch in context', () => {
    const r = renderPullRequest(
      state({ type: 'pull_request.opened', baseRef: 'release', labels: ['bug'] }),
    );
    const s = JSON.stringify(r.blocks);
    expect(s).toContain('release');
    expect(s).toContain('bug');
  });

  it('adds approve/merge/comment buttons for an open PR when a channel is given', () => {
    const r = renderPullRequest(state({ type: 'pull_request.opened' }), 'C1');
    const actions = r.blocks.find(
      (b): b is { type: string; elements: { action_id: string; value: string }[] } =>
        typeof b === 'object' && b !== null && (b as { type?: string }).type === 'actions',
    );
    expect(actions?.elements.map((e) => e.action_id)).toEqual([
      'gh_approve',
      'gh_merge',
      'gh_comment',
    ]);
    // channelId is baked into the button value; the message ts is not (unknown at render time).
    const value = JSON.parse(actions?.elements[0]?.value ?? '{}') as Record<string, unknown>;
    expect(value).toMatchObject({ repo: 'acme/web', prNumber: 42, channelId: 'C1' });
    expect(value['messageTs']).toBeUndefined();
  });

  it('omits merge on a draft and shows only comment', () => {
    const r = renderPullRequest(state({ type: 'pull_request.opened', draft: true }), 'C1');
    const actions = r.blocks.find(
      (b): b is { type: string; elements: { action_id: string }[] } =>
        typeof b === 'object' && b !== null && (b as { type?: string }).type === 'actions',
    );
    expect(actions?.elements.map((e) => e.action_id)).toEqual(['gh_comment']);
  });

  it('shows no buttons on a merged PR', () => {
    const r = renderPullRequest(
      state({ type: 'pull_request.closed', merged: true, mergedAt: '2026-01-02T00:00:00Z' }),
      'C1',
    );
    expect(r.blocks.some((b) => (b as { type?: string }).type === 'actions')).toBe(false);
  });

  it('omits buttons entirely when no channel is given', () => {
    const r = renderPullRequest(state({ type: 'pull_request.opened' }));
    expect(r.blocks.some((b) => (b as { type?: string }).type === 'actions')).toBe(false);
  });
});

describe('renderReply', () => {
  it('replies on approval and on merge, not on a plain update', () => {
    expect(
      renderReply(
        state({ type: 'pull_request_review.submitted', reviewState: 'approved' }),
        'pull_request_review.submitted',
      )?.text,
    ).toContain('Approved');
    expect(
      renderReply(
        state({ type: 'pull_request.closed', merged: true, mergedAt: '2026-01-02T00:00:00Z' }),
        'pull_request.closed',
      )?.text,
    ).toContain('Merged');
    expect(
      renderReply(state({ type: 'pull_request.synchronize' }), 'pull_request.synchronize'),
    ).toBeUndefined();
  });
});
