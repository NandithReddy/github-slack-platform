import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createPgPool, runMigrations, withTenant } from '../src/pg.js';
import { createTenant, purgeTenant } from '../src/repos.js';
import {
  createSubscription,
  listMatchingSubscriptions,
  listSubscriptions,
  deleteSubscription,
} from '../src/subscriptions.js';

const connectionString = process.env['DATABASE_URL'];
const suite = connectionString ? describe : describe.skip;

suite('subscriptions (Postgres, RLS-scoped)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPgPool({ connectionString: connectionString as string, max: 1 });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates, matches by event type, lists and deletes under tenant scope', async () => {
    const team = `TS-${randomUUID()}`;
    const t = await createTenant(pool, { slackTeamId: team });
    const repo = `acme/${randomUUID().slice(0, 8)}`;
    try {
      await withTenant(pool, t.tenant_id, async (c) => {
        await createSubscription(c, {
          tenantId: t.tenant_id,
          channelId: 'C1',
          repo,
          eventTypes: ['pull_request'],
          filters: { branch: 'main' },
        });

        const hit = await listMatchingSubscriptions(c, repo, 'pull_request');
        expect(hit).toHaveLength(1);
        expect(hit[0]?.channel_id).toBe('C1');
        expect(hit[0]?.filters).toEqual({ branch: 'main' });

        const miss = await listMatchingSubscriptions(c, repo, 'issues');
        expect(miss).toHaveLength(0);

        const all = await listSubscriptions(c, 'C1');
        expect(all).toHaveLength(1);

        expect(await deleteSubscription(c, { channelId: 'C1', repo })).toBe(true);
        expect(await listMatchingSubscriptions(c, repo, 'pull_request')).toHaveLength(0);
      });
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('an empty event_types subscribes to all events', async () => {
    const team = `TS-${randomUUID()}`;
    const t = await createTenant(pool, { slackTeamId: team });
    const repo = `acme/${randomUUID().slice(0, 8)}`;
    try {
      await withTenant(pool, t.tenant_id, async (c) => {
        await createSubscription(c, { tenantId: t.tenant_id, channelId: 'C2', repo });
        expect(await listMatchingSubscriptions(c, repo, 'anything')).toHaveLength(1);
      });
    } finally {
      await purgeTenant(pool, t.tenant_id);
    }
  });

  it('does not match another tenant repo (RLS isolation)', async () => {
    const a = await createTenant(pool, { slackTeamId: `TA-${randomUUID()}` });
    const b = await createTenant(pool, { slackTeamId: `TB-${randomUUID()}` });
    const repo = `acme/${randomUUID().slice(0, 8)}`;
    try {
      await withTenant(pool, a.tenant_id, (c) =>
        createSubscription(c, {
          tenantId: a.tenant_id,
          channelId: 'CA',
          repo,
          eventTypes: ['push'],
        }),
      );
      // Tenant B shares the repo string but must see nothing.
      const seenByB = await withTenant(pool, b.tenant_id, (c) =>
        listMatchingSubscriptions(c, repo, 'push'),
      );
      expect(seenByB).toHaveLength(0);
    } finally {
      await purgeTenant(pool, a.tenant_id);
      await purgeTenant(pool, b.tenant_id);
    }
  });
});
