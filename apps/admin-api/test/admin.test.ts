import { describe, it, expect } from 'vitest';
import { handleExport, handleErase } from '../src/handlers/admin.js';
import { handleSlackUninstall, handleGitHubUninstall } from '../src/handlers/uninstall.js';
import { makeDeps, req, ADMIN_TOKEN } from './helpers.js';

const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };

describe('admin export (GDPR/CCPA)', () => {
  it('requires a valid bearer token', async () => {
    const deps = makeDeps();
    const res = await handleExport(req('GET', '/admin/export', { query: 'tenant_id=t1' }), deps);
    expect(res.status).toBe(401);
  });

  it('returns 404 for an unknown tenant', async () => {
    const deps = makeDeps();
    const res = await handleExport(
      req('GET', '/admin/export', { query: 'tenant_id=missing', headers: auth }),
      deps,
    );
    expect(res.status).toBe(404);
  });

  it('exports metadata without any token ciphertext', async () => {
    const deps = makeDeps();
    const tenant = await deps.store.createTenant({ slackTeamId: 'T1' });
    await deps.store.upsertSlackInstallation({
      tenantId: tenant.tenant_id,
      teamId: 'T1',
      botTokenCipher: 'enc(super-secret-bot)',
      scopes: [],
    });
    await deps.store.upsertUserLink({
      tenantId: tenant.tenant_id,
      slackUserId: 'U1',
      userTokenCipher: 'enc(super-secret-user)',
    });

    const res = await handleExport(
      req('GET', '/admin/export', { query: `tenant_id=${tenant.tenant_id}`, headers: auth }),
      deps,
    );
    expect(res.status).toBe(200);
    const body = res.body as string;
    expect(body).not.toContain('super-secret-bot');
    expect(body).not.toContain('super-secret-user');
    expect(JSON.parse(body)).toMatchObject({
      slack_installations: [{ has_bot_token: true }],
      user_links: [{ has_user_token: true }],
    });
  });
});

describe('admin erase (GDPR/CCPA)', () => {
  it('requires a valid bearer token', async () => {
    const deps = makeDeps();
    const res = await handleErase(
      req('POST', '/admin/erase', {
        query: 'tenant_id=t1',
        headers: { authorization: 'Bearer wrong' },
      }),
      deps,
    );
    expect(res.status).toBe(401);
    expect(deps.store.purged).toHaveLength(0);
  });

  it('purges the tenant', async () => {
    const deps = makeDeps();
    const res = await handleErase(
      req('POST', '/admin/erase', { query: 'tenant_id=t1', headers: auth }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(deps.store.purged).toEqual(['t1']);
  });
});

describe('uninstall teardown (S2-7)', () => {
  it('purges the tenant resolved from a slack team', async () => {
    const deps = makeDeps();
    const tenant = await deps.store.createTenant({ slackTeamId: 'T9' });
    const res = await handleSlackUninstall(
      req('POST', '/internal/uninstall/slack', { query: 'team_id=T9', headers: auth }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(deps.store.purged).toEqual([tenant.tenant_id]);
  });

  it('is a no-op for an unknown slack team', async () => {
    const deps = makeDeps();
    const res = await handleSlackUninstall(
      req('POST', '/internal/uninstall/slack', { query: 'team_id=nope', headers: auth }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(deps.store.purged).toHaveLength(0);
  });

  it('purges the tenant resolved from a github installation', async () => {
    const deps = makeDeps();
    await deps.store.linkGithubInstallation({
      installationId: 77,
      tenantId: 'tenant-X',
      orgLogin: 'org',
    });
    const res = await handleGitHubUninstall(
      req('POST', '/internal/uninstall/github', { query: 'installation_id=77', headers: auth }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(deps.store.purged).toEqual(['tenant-X']);
  });

  it('rejects uninstall without the internal bearer', async () => {
    const deps = makeDeps();
    const res = await handleGitHubUninstall(
      req('POST', '/internal/uninstall/github', { query: 'installation_id=77' }),
      deps,
    );
    expect(res.status).toBe(401);
  });
});
