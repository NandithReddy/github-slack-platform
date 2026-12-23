import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createPgPool, runMigrations, withTenant } from '../src/pg.js';
import { createTenant, purgeTenant } from '../src/repos.js';
import {
  createApproval,
  getApproval,
  setApprovalMessage,
  decideApproval,
  listExpiredApprovals,
} from '../src/deploy.js';
import { addApprover, listApprovers, removeApprover, canApprove } from '../src/approver.js';

const connectionString = process.env['DATABASE_URL'];
const suite = connectionString ? describe : describe.skip;

suite('deploy approvals + approvers (Postgres, RLS-scoped)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPgPool({ connectionString: connectionString as string, max: 1 });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates, annotates and decides an approval (idempotent on second decide)', async () => {
    const t = await createTenant(pool, { slackTeamId: `TD-${randomUUID()}` });
    try {
      const id = await withTenant(pool, t.tenant_id, async (c) => {
        const row = await createApproval(c, {
          tenantId: t.tenant_id,
          repo: 'acme/web',
          runId: 99,
          environment: 'prod',
          callbackUrl: 'https://api.github.com/callback/1',
          requesterLogin: 'octocat',
          expiresAt: new Date(Date.now() + 3600_000),
        });
        expect(row.state).toBe('pending');
        await setApprovalMessage(c, row.id, 'C1', 'ts-1');
        return row.id;
      });

      await withTenant(pool, t.tenant_id, async (c) => {
        const first = await decideApproval(c, id, 'approved', 'U1', new Date());
        expect(first?.state).toBe('approved');
        expect(first?.decided_by).toBe('U1');
        expect(first?.channel_id).toBe('C1');
        // Second decide is a no-op (not pending) → undefined.
        const second = await decideApproval(c, id, 'rejected', 'U2', new Date());
        expect(second).toBeUndefined();
        const read = await getApproval(c, id);
        expect(read?.state).toBe('approved');
      });
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('lists expired pending approvals across tenants (system sweep)', async () => {
    const t = await createTenant(pool, { slackTeamId: `TE-${randomUUID()}` });
    try {
      const past = new Date(Date.now() - 1000);
      const future = new Date(Date.now() + 3600_000);
      const expiredId = await withTenant(pool, t.tenant_id, async (c) => {
        const a = await createApproval(c, {
          tenantId: t.tenant_id,
          repo: 'acme/web',
          runId: 1,
          environment: 'prod',
          callbackUrl: 'u',
          expiresAt: past,
        });
        await createApproval(c, {
          tenantId: t.tenant_id,
          repo: 'acme/web',
          runId: 2,
          environment: 'prod',
          callbackUrl: 'u',
          expiresAt: future,
        });
        return a.id;
      });

      const expired = await listExpiredApprovals(pool, new Date());
      const mine = expired.filter((r) => r.tenant_id === t.tenant_id);
      expect(mine.map((r) => r.id)).toEqual([expiredId]);
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('adds, lists and removes approvers under RLS', async () => {
    const t = await createTenant(pool, { slackTeamId: `TAP-${randomUUID()}` });
    try {
      await withTenant(pool, t.tenant_id, async (c) => {
        await addApprover(c, { tenantId: t.tenant_id, slackUserId: 'U1' });
        await addApprover(c, { tenantId: t.tenant_id, environment: 'prod', slackUserId: 'U2' });
        await addApprover(c, { tenantId: t.tenant_id, slackUserId: 'U1' }); // dup, no-op
        const list = await listApprovers(c, t.tenant_id);
        expect(list).toHaveLength(2);
        expect(await removeApprover(c, { tenantId: t.tenant_id, slackUserId: 'U1' })).toBe(true);
        expect(await listApprovers(c, t.tenant_id)).toHaveLength(1);
      });
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });
});

describe('canApprove (pure)', () => {
  const approvers = [
    { environment: '', slack_user_id: 'U1' },
    { environment: 'prod', slack_user_id: 'U2' },
  ];

  it('allows an all-environments approver', () => {
    expect(canApprove({ approvers, environment: 'staging', actorSlackId: 'U1' }).allowed).toBe(
      true,
    );
  });

  it('scopes an environment-specific approver', () => {
    expect(canApprove({ approvers, environment: 'prod', actorSlackId: 'U2' }).allowed).toBe(true);
    expect(canApprove({ approvers, environment: 'staging', actorSlackId: 'U2' }).allowed).toBe(
      false,
    );
  });

  it('is fail-closed when no approver matches', () => {
    expect(canApprove({ approvers: [], environment: 'prod', actorSlackId: 'U1' }).allowed).toBe(
      false,
    );
  });

  it('blocks the requester from approving their own deploy (SoD)', () => {
    const d = canApprove({
      approvers,
      environment: 'prod',
      actorSlackId: 'U1',
      actorGithubLogin: 'OctoCat',
      requesterLogin: 'octocat',
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain('your own');
  });
});
