import { describe, it, expect } from 'vitest';
import type { DeployApprovalRow } from '@ghsp/store';
import { sweepExpiredApprovals, type SweepDeps } from '../src/sweep.js';
import { fakeSlack, fakeLogger, type FakeSlack } from './helpers.js';

function row(id: string, overrides: Partial<DeployApprovalRow> = {}): DeployApprovalRow {
  return {
    id,
    tenant_id: 'tenant-1',
    repo: 'acme/web',
    run_id: 1,
    environment: 'prod',
    callback_url: 'u',
    requester_login: 'octocat',
    channel_id: 'C1',
    message_ts: `ts-${id}`,
    state: 'pending',
    decided_by: null,
    decided_at: null,
    expires_at: new Date(Date.now() - 1000),
    ...overrides,
  };
}

interface Harness {
  deps: SweepDeps;
  slack: FakeSlack;
  marked: string[];
}

function makeDeps(input: {
  expired: DeployApprovalRow[];
  markOk?: (id: string) => boolean;
}): Harness {
  const slack = fakeSlack();
  const marked: string[] = [];
  const deps: SweepDeps = {
    listExpired: () => Promise.resolve(input.expired),
    markExpired: (_t, id) => {
      const ok = input.markOk ? input.markOk(id) : true;
      if (ok) marked.push(id);
      return Promise.resolve(ok);
    },
    slackFor: () => Promise.resolve(slack),
    logger: fakeLogger(),
  };
  return { deps, slack, marked };
}

describe('sweepExpiredApprovals', () => {
  it('expires pending approvals and posts a notice — never calls GitHub (hold, not reject)', async () => {
    const h = makeDeps({ expired: [row('a'), row('b')] });
    const count = await sweepExpiredApprovals(h.deps, new Date());

    expect(count).toBe(2);
    expect(h.marked).toEqual(['a', 'b']);
    expect(h.slack.updates.map((u) => u.ts)).toEqual(['ts-a', 'ts-b']);
    expect(h.slack.updates[0]?.text).toContain('expired');
    // SweepDeps has no reviewDeployment — structurally proves no GitHub reject path.
  });

  it('skips the notice for a row that was decided between scan and update (race)', async () => {
    const h = makeDeps({ expired: [row('a'), row('b')], markOk: (id) => id === 'a' });
    const count = await sweepExpiredApprovals(h.deps, new Date());
    expect(count).toBe(1);
    expect(h.slack.updates.map((u) => u.ts)).toEqual(['ts-a']);
  });

  it('expires a row with no stored message without posting', async () => {
    const h = makeDeps({ expired: [row('a', { channel_id: null, message_ts: null })] });
    const count = await sweepExpiredApprovals(h.deps, new Date());
    expect(count).toBe(1);
    expect(h.slack.updates).toEqual([]);
  });
});
