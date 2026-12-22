import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createPgPool, runMigrations, withTenant } from '../src/pg.js';
import { createTenant, purgeTenant } from '../src/repos.js';
import { getPolicy, upsertPolicy, evaluatePolicy } from '../src/policy.js';
import { appendAudit, listAudit } from '../src/audit.js';

const connectionString = process.env['DATABASE_URL'];
const suite = connectionString ? describe : describe.skip;

suite('policy + audit (Postgres, RLS-scoped)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPgPool({ connectionString: connectionString as string, max: 1 });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('upserts and reads a tenant policy', async () => {
    const t = await createTenant(pool, { slackTeamId: `TP-${randomUUID()}` });
    try {
      await withTenant(pool, t.tenant_id, async (c) => {
        await upsertPolicy(c, {
          tenantId: t.tenant_id,
          allowedRepos: ['acme/web'],
          allowedActions: ['merge'],
        });
        const p = await getPolicy(c, t.tenant_id);
        expect(p?.allowed_repos).toEqual(['acme/web']);
        expect(p?.allowed_actions).toEqual(['merge']);
      });
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('appends allowed and refused audit rows and reads them back', async () => {
    const t = await createTenant(pool, { slackTeamId: `TA-${randomUUID()}` });
    try {
      await withTenant(pool, t.tenant_id, async (c) => {
        await appendAudit(c, {
          tenantId: t.tenant_id,
          actor: 'U1',
          action: 'merge',
          target: 'acme/web#42',
          outcome: 'allowed',
          requestId: 'req-1',
        });
        await appendAudit(c, {
          tenantId: t.tenant_id,
          actor: 'U2',
          action: 'merge',
          target: 'acme/web#43',
          outcome: 'refused',
        });
        const rows = await listAudit(c, t.tenant_id);
        expect(rows).toHaveLength(2);
        expect(rows.map((r) => r.outcome).sort()).toEqual(['allowed', 'refused']);
      });
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });
});

describe('evaluatePolicy (pure)', () => {
  it('allows everything when no policy exists', () => {
    expect(evaluatePolicy(undefined, { repo: 'acme/web', action: 'merge' }).allowed).toBe(true);
  });

  it('enforces allowed_repos and allowed_actions when set', () => {
    const policy = { tenant_id: 't', allowed_repos: ['acme/web'], allowed_actions: ['approve'] };
    expect(evaluatePolicy(policy, { repo: 'acme/web', action: 'approve' }).allowed).toBe(true);
    expect(evaluatePolicy(policy, { repo: 'other/repo', action: 'approve' }).allowed).toBe(false);
    expect(evaluatePolicy(policy, { repo: 'acme/web', action: 'merge' }).allowed).toBe(false);
  });

  it('empty lists mean no restriction', () => {
    const policy = { tenant_id: 't', allowed_repos: [], allowed_actions: [] };
    expect(evaluatePolicy(policy, { repo: 'any/repo', action: 'merge' }).allowed).toBe(true);
  });
});
