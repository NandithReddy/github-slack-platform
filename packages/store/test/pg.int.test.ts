import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createPgPool, runMigrations, withTenant } from '../src/pg.js';
import {
  createTenant,
  upsertSlackInstallation,
  upsertUserLink,
  listSlackTeamIds,
  findTenantBySlackTeam,
  purgeTenant,
  exportTenant,
} from '../src/repos.js';

const connectionString = process.env['DATABASE_URL'];
const suite = connectionString ? describe : describe.skip;

suite('Postgres: migrations, RLS, pooling isolation', () => {
  // max: 1 forces both tenant-scoped transactions onto the SAME physical connection,
  // so the test proves context does not leak across a pooled reuse (S2-3).
  let pool: Pool;

  beforeAll(async () => {
    pool = createPgPool({ connectionString: connectionString as string, max: 1 });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('is idempotent: re-running applies nothing', async () => {
    const ran = await runMigrations(pool);
    expect(ran).toEqual([]);
  });

  it('isolates tenants under RLS even after the pooled connection is reused', async () => {
    const teamA = `TA-${randomUUID()}`;
    const teamB = `TB-${randomUUID()}`;
    const a = await createTenant(pool, { slackTeamId: teamA });
    const b = await createTenant(pool, { slackTeamId: teamB });
    try {
      await upsertSlackInstallation(pool, {
        tenantId: a.tenant_id,
        teamId: teamA,
        botTokenCipher: 'cipherA',
        scopes: ['chat:write'],
      });
      await upsertSlackInstallation(pool, {
        tenantId: b.tenant_id,
        teamId: teamB,
        botTokenCipher: 'cipherB',
        scopes: ['chat:write'],
      });

      const seenByA = await withTenant(pool, a.tenant_id, (c) => listSlackTeamIds(c));
      const seenByB = await withTenant(pool, b.tenant_id, (c) => listSlackTeamIds(c));

      expect(seenByA).toEqual([teamA]);
      expect(seenByB).toEqual([teamB]);
      // tenant A must never see tenant B's row, even though B's scope ran on the same connection.
      expect(seenByA).not.toContain(teamB);
    } finally {
      await purgeTenant(pool, a.tenant_id);
      await purgeTenant(pool, b.tenant_id);
    }
  });

  it('purges a tenant and its children', async () => {
    const team = `TP-${randomUUID()}`;
    const t = await createTenant(pool, { slackTeamId: team });
    await upsertSlackInstallation(pool, {
      tenantId: t.tenant_id,
      teamId: team,
      botTokenCipher: 'c',
      scopes: [],
    });
    await purgeTenant(pool, t.tenant_id);
    expect(await findTenantBySlackTeam(pool, team)).toBeUndefined();
  });

  it('exports tenant data as metadata without token ciphertext', async () => {
    const team = `TX-${randomUUID()}`;
    const t = await createTenant(pool, { slackTeamId: team });
    try {
      await upsertSlackInstallation(pool, {
        tenantId: t.tenant_id,
        teamId: team,
        botTokenCipher: 'secret-cipher',
        scopes: ['chat:write'],
      });
      await upsertUserLink(pool, {
        tenantId: t.tenant_id,
        slackUserId: 'U1',
        githubLogin: 'octocat',
        userTokenCipher: 'secret-cipher',
      });

      const dump = await exportTenant(pool, t.tenant_id);
      expect(dump.tenant?.slack_team_id).toBe(team);
      expect(dump.slack_installations[0]?.has_bot_token).toBe(true);
      expect(dump.user_links[0]?.github_login).toBe('octocat');
      expect(JSON.stringify(dump)).not.toContain('secret-cipher');
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });
});
