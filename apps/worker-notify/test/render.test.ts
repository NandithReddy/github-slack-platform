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
