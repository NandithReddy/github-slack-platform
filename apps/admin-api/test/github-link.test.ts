import { describe, it, expect } from 'vitest';
import {
  handleGitHubSetupCallback,
  handleGitHubUserConnect,
  handleGitHubUserCallback,
} from '../src/handlers/github-link.js';
import { signState } from '../src/state.js';
import { makeDeps, req, STATE_SECRET } from './helpers.js';

describe('github setup callback', () => {
  it('links the installation to the tenant from the state', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const state = signState(
      STATE_SECRET,
      { purpose: 'github_setup', tenantId: 'tenant-1' },
      { now: 1000 },
    );
    const res = await handleGitHubSetupCallback(
      req('GET', '/github/setup/callback', {
        query: `installation_id=42&setup_action=install&state=${encodeURIComponent(state)}`,
      }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(deps.store.linkedGithub).toEqual([
      { installationId: 42, tenantId: 'tenant-1', orgLogin: 'acme-org' },
    ]);
  });

  it('rejects a cross-purpose state (cannot link with a slack_install state)', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const state = signState(
      STATE_SECRET,
      { purpose: 'slack_install', tenantId: 'tenant-1' },
      { now: 1000 },
    );
    const res = await handleGitHubSetupCallback(
      req('GET', '/github/setup/callback', {
        query: `installation_id=42&state=${encodeURIComponent(state)}`,
      }),
      deps,
    );
    expect(res.status).toBe(400);
    expect(deps.store.linkedGithub).toHaveLength(0);
  });

  it('rejects a non-numeric installation id', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const state = signState(
      STATE_SECRET,
      { purpose: 'github_setup', tenantId: 'tenant-1' },
      { now: 1000 },
    );
    const res = await handleGitHubSetupCallback(
      req('GET', '/github/setup/callback', {
        query: `installation_id=abc&state=${encodeURIComponent(state)}`,
      }),
      deps,
    );
    expect(res.status).toBe(400);
  });
});

describe('github user connect', () => {
  it('redirects to GitHub authorize with a state binding tenant + slack user', () => {
    const deps = makeDeps();
    const res = handleGitHubUserConnect(
      req('GET', '/github/connect', { query: 'tenant_id=tenant-1&slack_user_id=U9' }),
      deps,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers?.['location'] as string);
    expect(loc.origin + loc.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(loc.searchParams.get('state')).toBeTruthy();
  });

  it('requires tenant_id and slack_user_id', () => {
    const deps = makeDeps();
    const res = handleGitHubUserConnect(
      req('GET', '/github/connect', { query: 'tenant_id=x' }),
      deps,
    );
    expect(res.status).toBe(400);
  });
});

describe('github user callback', () => {
  it('stores an encrypted user token bound to the slack user', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const state = signState(
      STATE_SECRET,
      { purpose: 'github_user', tenantId: 'tenant-1', slackUserId: 'U9' },
      { now: 1000 },
    );
    const res = await handleGitHubUserCallback(
      req('GET', '/github/connect/callback', {
        query: `code=xyz&state=${encodeURIComponent(state)}`,
      }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(deps.store.userLinks).toEqual([
      { tenantId: 'tenant-1', slackUserId: 'U9', userTokenCipher: 'enc(gho-secret)' },
    ]);
  });

  it('rejects a tampered state', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const res = await handleGitHubUserCallback(
      req('GET', '/github/connect/callback', { query: 'code=xyz&state=bad.sig' }),
      deps,
    );
    expect(res.status).toBe(400);
    expect(deps.store.userLinks).toHaveLength(0);
  });
});
