import { redirect, json, type HttpRequest, type HttpResponse } from '../http.js';
import type { AdminDeps } from '../deps.js';
import { signState, verifyState } from '../state.js';

/**
 * Step 3: GitHub App install redirects to our Setup URL with `installation_id`, `setup_action`
 * and the `state` we minted in step 2. Verify the state binds this to the tenant, read the org
 * login from the App API (GitHub doesn't put it in the redirect), and record the linkage.
 * GET /github/setup/callback.
 */
export async function handleGitHubSetupCallback(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  const q = new URLSearchParams(req.query);
  const installationIdRaw = q.get('installation_id');
  const stateToken = q.get('state');
  const now = deps.now?.() ?? Date.now();

  if (!installationIdRaw || !stateToken)
    return json(400, { error: 'missing_installation_or_state' });
  const installationId = Number(installationIdRaw);
  if (!Number.isInteger(installationId) || installationId <= 0) {
    return json(400, { error: 'invalid_installation_id' });
  }

  const state = verifyState(deps.config.stateSecret, stateToken, now);
  const tenantId = state?.['tenantId'];
  if (!state || state['purpose'] !== 'github_setup' || typeof tenantId !== 'string') {
    return json(400, { error: 'invalid_state' });
  }

  const meta = await deps.githubApp.getInstallation(installationId);
  await deps.store.linkGithubInstallation({
    installationId,
    tenantId,
    orgLogin: meta.orgLogin,
    repoSelection: meta.repoSelection,
  });

  deps.logger.info(
    { tenant_id: tenantId, installation_id: installationId },
    'github installation linked',
  );
  return json(200, { ok: true, tenant_id: tenantId, org: meta.orgLogin });
}

/**
 * Per-user GitHub connect, initiated from Slack. Binds the Slack user to a GitHub user OAuth so
 * actions carry their identity. GET /github/connect?tenant_id&slack_user_id.
 */
export function handleGitHubUserConnect(req: HttpRequest, deps: AdminDeps): HttpResponse {
  const q = new URLSearchParams(req.query);
  const tenantId = q.get('tenant_id');
  const slackUserId = q.get('slack_user_id');
  const now = deps.now?.() ?? Date.now();

  if (!tenantId || !slackUserId) return json(400, { error: 'missing_params' });

  const state = signState(
    deps.config.stateSecret,
    { purpose: 'github_user', tenantId, slackUserId },
    { now },
  );
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', deps.config.githubClientId);
  url.searchParams.set('redirect_uri', `${deps.config.publicBaseUrl}/github/connect/callback`);
  url.searchParams.set('state', state);
  return redirect(url.toString());
}

/**
 * GitHub redirects back with the user's `code`. Verify state, exchange it, encrypt + store the
 * user token against the Slack user. GET /github/connect/callback.
 */
export async function handleGitHubUserCallback(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  const q = new URLSearchParams(req.query);
  const code = q.get('code');
  const stateToken = q.get('state');
  const now = deps.now?.() ?? Date.now();

  if (!code || !stateToken) return json(400, { error: 'missing_code_or_state' });
  const state = verifyState(deps.config.stateSecret, stateToken, now);
  const tenantId = state?.['tenantId'];
  const slackUserId = state?.['slackUserId'];
  if (
    !state ||
    state['purpose'] !== 'github_user' ||
    typeof tenantId !== 'string' ||
    typeof slackUserId !== 'string'
  ) {
    return json(400, { error: 'invalid_state' });
  }

  const result = await deps.githubOAuth.exchangeUserCode(code);
  const userTokenCipher = await deps.vault.encrypt(result.userToken);
  await deps.store.upsertUserLink({ tenantId, slackUserId, userTokenCipher });

  deps.logger.info({ tenant_id: tenantId, slack_user_id: slackUserId }, 'github user linked');
  return json(200, { ok: true });
}
