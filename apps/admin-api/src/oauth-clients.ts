import { createSign } from 'node:crypto';

/**
 * OAuth token-exchange clients, defined as interfaces so handlers can be tested with fakes — no
 * real Slack/GitHub needed to build or test (ADR 0005). The real implementations use the vendors'
 * token endpoints and are wired by the owner when running live.
 */
export interface SlackOAuthResult {
  teamId: string;
  enterpriseId?: string | null;
  botUserId?: string | null;
  botToken: string;
  scopes: string[];
}

export interface SlackOAuthClient {
  exchangeCode(code: string): Promise<SlackOAuthResult>;
}

export interface GitHubUserResult {
  userToken: string;
}

export interface GitHubUserClient {
  exchangeUserCode(code: string): Promise<GitHubUserResult>;
}

/** Real Slack client: POST https://slack.com/api/oauth.v2.access (form-encoded). */
export function createSlackOAuthClient(cfg: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): SlackOAuthClient {
  return {
    async exchangeCode(code) {
      const res = await fetch('https://slack.com/api/oauth.v2.access', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          redirect_uri: cfg.redirectUri,
        }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        error?: string;
        team?: { id: string };
        enterprise?: { id: string } | null;
        bot_user_id?: string;
        access_token?: string;
        scope?: string;
      };
      if (!data.ok || !data.team?.id || !data.access_token) {
        throw new Error(`slack oauth failed: ${data.error ?? 'unknown'}`);
      }
      return {
        teamId: data.team.id,
        enterpriseId: data.enterprise?.id ?? null,
        botUserId: data.bot_user_id ?? null,
        botToken: data.access_token,
        scopes: data.scope ? data.scope.split(',') : [],
      };
    },
  };
}

/** Real GitHub user client: POST https://github.com/login/oauth/access_token (JSON response). */
export function createGitHubUserClient(cfg: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): GitHubUserClient {
  return {
    async exchangeUserCode(code) {
      const res = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          redirect_uri: cfg.redirectUri,
        }),
      });
      const data = (await res.json()) as { access_token?: string; error?: string };
      if (!data.access_token) {
        throw new Error(`github oauth failed: ${data.error ?? 'unknown'}`);
      }
      return { userToken: data.access_token };
    },
  };
}

export interface GitHubInstallation {
  orgLogin: string;
  repoSelection: string | null;
}

/**
 * Reads App-level installation metadata (the org login and repo selection) that GitHub does NOT
 * include in the Setup-URL redirect. The real client authenticates as the App with a short-lived
 * RS256 JWT; faked in handler tests.
 */
export interface GitHubAppClient {
  getInstallation(installationId: number): Promise<GitHubInstallation>;
}

/** Mint a ~9-minute App JWT (RS256) per GitHub's App-authentication spec. */
function appJwt(appId: string, privateKeyPem: string, now: number): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const iat = Math.floor(now / 1000) - 30;
  const payload = { iat, exp: iat + 540, iss: appId };
  const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signingInput = `${enc(header)}.${enc(payload)}`;
  const sig = createSign('RSA-SHA256').update(signingInput).sign(privateKeyPem, 'base64url');
  return `${signingInput}.${sig}`;
}

/** Real GitHub App client: GET https://api.github.com/app/installations/{id} with an App JWT. */
export function createGitHubAppClient(cfg: {
  appId: string;
  privateKeyPem: string;
  now?: () => number;
}): GitHubAppClient {
  return {
    async getInstallation(installationId) {
      const jwt = appJwt(cfg.appId, cfg.privateKeyPem, cfg.now?.() ?? Date.now());
      const res = await fetch(`https://api.github.com/app/installations/${installationId}`, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${jwt}`,
          'x-github-api-version': '2022-11-28',
        },
      });
      if (!res.ok) {
        throw new Error(`github app installation fetch failed: ${res.status}`);
      }
      const data = (await res.json()) as {
        account?: { login?: string };
        repository_selection?: string;
      };
      const orgLogin = data.account?.login;
      if (!orgLogin) throw new Error('github installation has no account login');
      return { orgLogin, repoSelection: data.repository_selection ?? null };
    },
  };
}
