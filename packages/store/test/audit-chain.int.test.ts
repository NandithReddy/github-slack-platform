import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createPgPool, runMigrations, withTenant } from '../src/pg.js';
import { createTenant, purgeTenant } from '../src/repos.js';
import { appendAudit, verifyAuditChain, listAudit } from '../src/audit.js';

const connectionString = process.env['DATABASE_URL'];
const suite = connectionString ? describe : describe.skip;

suite('audit hash chain (Postgres, tamper-evident)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPgPool({ connectionString: connectionString as string, max: 2 });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function seed(tenantId: string): Promise<void> {
    await withTenant(pool, tenantId, async (c) => {
      await appendAudit(c, {
        tenantId,
        actor: 'U1',
        action: 'merge',
        target: 'acme/web#1',
        outcome: 'allowed',
        requestId: 'r1',
      });
      await appendAudit(c, {
        tenantId,
        actor: 'U2',
        action: 'approve',
        target: 'acme/web#2',
        outcome: 'refused',
      });
      await appendAudit(c, {
        tenantId,
        actor: 'U3',
        action: 'comment',
        target: 'acme/web#3',
        outcome: 'allowed',
        requestId: 'r3',
      });
    });
  }

  it('verifies an intact chain', async () => {
    const t = await createTenant(pool, { slackTeamId: `TH-${randomUUID()}` });
    try {
      await seed(t.tenant_id);
      const result = await withTenant(pool, t.tenant_id, (c) => verifyAuditChain(c, t.tenant_id));
      expect(result.ok).toBe(true);
      expect(result.count).toBe(3);
      // Each row carries a chain link.
      const rows = await withTenant(pool, t.tenant_id, (c) => listAudit(c, t.tenant_id));
      expect(rows.every((r) => r.row_hash && r.prev_hash !== undefined)).toBe(true);
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('detects an edited row', async () => {
    const t = await createTenant(pool, { slackTeamId: `TH-${randomUUID()}` });
    try {
      await seed(t.tenant_id);
      // Tamper: the owner connection bypasses RLS; edit the middle row's target in place.
      await pool.query(
        `UPDATE audit_log SET target = 'acme/web#HACKED'
         WHERE tenant_id = $1 AND action = 'approve'`,
        [t.tenant_id],
      );
      const result = await withTenant(pool, t.tenant_id, (c) => verifyAuditChain(c, t.tenant_id));
      expect(result.ok).toBe(false);
      expect(result.brokenAtId).toBeDefined();
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('detects a deleted row (broken link)', async () => {
    const t = await createTenant(pool, { slackTeamId: `TH-${randomUUID()}` });
    try {
      await seed(t.tenant_id);
      await pool.query(`DELETE FROM audit_log WHERE tenant_id = $1 AND action = 'approve'`, [
        t.tenant_id,
      ]);
      const result = await withTenant(pool, t.tenant_id, (c) => verifyAuditChain(c, t.tenant_id));
      expect(result.ok).toBe(false);
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('an empty trail verifies trivially', async () => {
    const t = await createTenant(pool, { slackTeamId: `TH-${randomUUID()}` });
    try {
      const result = await withTenant(pool, t.tenant_id, (c) => verifyAuditChain(c, t.tenant_id));
      expect(result.ok).toBe(true);
      expect(result.count).toBe(0);
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });
});
