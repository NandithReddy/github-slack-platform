import { redirect, json, type HttpRequest, type HttpResponse } from '../http.js';
import type { AdminDeps } from '../deps.js';
import { signState, verifyState } from '../state.js';

/**
 * Step 1 of install (ADR 0005): send the admin to Slack's OAuth consent with a signed `state`
 * carrying the purpose + nonce + expiry. GET /slack/install.
 */
export function handleSlackInstallStart(_req: HttpRequest, deps: AdminDeps): HttpResponse {
  const now = deps.now?.() ?? Date.now();
  const state = signState(deps.config.stateSecret, { purpose: 'slack_install' }, { now });
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', deps.config.slackClientId);
  url.searchParams.set('scope', deps.config.slackInstallScopes.join(','));
  url.searchParams.set('redirect_uri', `${deps.config.publicBaseUrl}/slack/oauth/callback`);
  url.searchParams.set('state', state);
  return redirect(url.toString());
}

/**
 * Step 2: Slack redirects back with `code` + `state`. Verify state, exchange the code for a bot
 * token, provision the tenant, encrypt + store the bot token, then hand off to the GitHub App
 * install (step 3) with a fresh state binding the new tenant. GET /slack/oauth/callback.
 */
export async function handleSlackOAuthCallback(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  const q = new URLSearchParams(req.query);
  const code = q.get('code');
  const stateToken = q.get('state');
  const now = deps.now?.() ?? Date.now();

  if (!code || !stateToken) return json(400, { error: 'missing_code_or_state' });
  const state = verifyState(deps.config.stateSecret, stateToken, now);
  if (!state || state['purpose'] !== 'slack_install') {
    return json(400, { error: 'invalid_state' });
  }

  const result = await deps.slackOAuth.exchangeCode(code);
  const tenant = await deps.store.createTenant({
    slackTeamId: result.teamId,
    enterpriseId: result.enterpriseId ?? null,
  });
  const botTokenCipher = await deps.vault.encrypt(result.botToken);
  await deps.store.upsertSlackInstallation({
    tenantId: tenant.tenant_id,
    teamId: result.teamId,
    enterpriseId: result.enterpriseId ?? null,
    botUserId: result.botUserId ?? null,
    botTokenCipher,
    scopes: result.scopes,
  });

  deps.logger.info({ tenant_id: tenant.tenant_id }, 'slack installation stored');

  const next = signState(
    deps.config.stateSecret,
    { purpose: 'github_setup', tenantId: tenant.tenant_id },
    { now },
  );
  const install = new URL(`https://github.com/apps/${deps.config.githubAppSlug}/installations/new`);
  install.searchParams.set('state', next);
  return redirect(install.toString());
}
