import { describe, it, expect } from 'vitest';
import {
  handleSlackInstallStart,
  handleSlackOAuthCallback,
} from '../src/handlers/slack-install.js';
import { signState } from '../src/state.js';
import { makeDeps, req, STATE_SECRET } from './helpers.js';

describe('slack install start', () => {
  it('redirects to Slack authorize with a signed state', () => {
    const deps = makeDeps();
    const res = handleSlackInstallStart(req('GET', '/slack/install'), deps);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers?.['location'] as string);
    expect(loc.origin + loc.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(loc.searchParams.get('client_id')).toBe('slack-client');
    expect(loc.searchParams.get('state')).toBeTruthy();
  });
});

describe('slack oauth callback', () => {
  function validState(now = 1000): string {
    return signState(STATE_SECRET, { purpose: 'slack_install' }, { now });
  }

  it('provisions a tenant, encrypts the bot token, and hands off to GitHub install', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const state = validState();
    const res = await handleSlackOAuthCallback(
      req('GET', '/slack/oauth/callback', { query: `code=abc&state=${encodeURIComponent(state)}` }),
      deps,
    );

    expect(res.status).toBe(302);
    const loc = new URL(res.headers?.['location'] as string);
    expect(loc.pathname).toBe('/apps/ghsp-dev/installations/new');
    expect(loc.searchParams.get('state')).toBeTruthy();

    expect(deps.store.tenants.size).toBe(1);
    expect(deps.store.slackInstalls).toHaveLength(1);
    // Token passed through the vault before storage (fake vault wraps as enc(...)).
    expect(deps.store.slackInstalls[0]?.botTokenCipher).toBe('enc(xoxb-secret)');
  });

  it('rejects a missing code', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const res = await handleSlackOAuthCallback(
      req('GET', '/slack/oauth/callback', { query: `state=${encodeURIComponent(validState())}` }),
      deps,
    );
    expect(res.status).toBe(400);
  });

  it('rejects a bad state', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const res = await handleSlackOAuthCallback(
      req('GET', '/slack/oauth/callback', { query: 'code=abc&state=forged.sig' }),
      deps,
    );
    expect(res.status).toBe(400);
    expect(deps.store.tenants.size).toBe(0);
  });

  it('rejects a state minted for a different purpose', async () => {
    const deps = makeDeps({ now: () => 1000 });
    const wrong = signState(STATE_SECRET, { purpose: 'github_user' }, { now: 1000 });
    const res = await handleSlackOAuthCallback(
      req('GET', '/slack/oauth/callback', { query: `code=abc&state=${encodeURIComponent(wrong)}` }),
      deps,
    );
    expect(res.status).toBe(400);
  });
});
