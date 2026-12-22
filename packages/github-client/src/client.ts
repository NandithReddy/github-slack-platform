import { createSign } from 'node:crypto';

/**
 * Minimal GitHub App client (ADR 0008). It mints a short-lived **installation access token**
 * (App JWT → `POST /app/installations/{id}/access_tokens`, 1-hour lifetime) and caches it until
 * just before expiry, then makes **conditional GETs** (`If-None-Match`) for state reconciliation.
 *
 * Tokens are treated as **opaque** strings of any length — never length-validated (RESEARCH §6).
 * A `304 Not Modified` does not count against the primary rate limit (RESEARCH §8), so refetching
 * current state before a render is cheap. HTTP is injected as `fetch` so tests use fakes.
 */

export interface MinimalResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<MinimalResponse>;

/** GitHub returned a primary or secondary rate-limit response (403 or 429). */
export class GithubRateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`github rate limited; retry after ${retryAfterSeconds}s`);
    this.name = 'GithubRateLimitedError';
  }
}

export type ConditionalResult =
  | { status: 200; body: unknown; etag: string | null }
  | { status: 304 };

export interface GithubClient {
  /** Conditional GET of an absolute API URL or a `/`-path; returns 200+body+etag or 304. */
  conditionalGet(pathOrUrl: string, etag?: string): Promise<ConditionalResult>;
}

const DEFAULT_BASE = 'https://api.github.com';
/** Refresh the installation token this many ms before its stated expiry. */
const TOKEN_SKEW_MS = 60_000;

/** Mint a ~9-minute App JWT (RS256) per GitHub's App-authentication spec. */
export function appJwt(appId: string, privateKeyPem: string, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 30;
  const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signingInput = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat, exp: iat + 540, iss: appId })}`;
  const sig = createSign('RSA-SHA256').update(signingInput).sign(privateKeyPem, 'base64url');
  return `${signingInput}.${sig}`;
}

function rateLimitRetrySeconds(res: MinimalResponse, nowMs: number): number {
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter) return Number(retryAfter);
  const reset = res.headers.get('x-ratelimit-reset');
  if (reset) return Math.max(1, Math.ceil(Number(reset) - nowMs / 1000));
  return 60;
}

function isRateLimited(res: MinimalResponse): boolean {
  if (res.status === 429) return true;
  // A 403 with remaining budget 0 (primary) or a secondary-limit response.
  return res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0';
}

export function createGithubClient(opts: {
  appId: string;
  privateKeyPem: string;
  installationId: number;
  fetch: FetchLike;
  baseUrl?: string;
  now?: () => number;
}): GithubClient {
  const base = opts.baseUrl ?? DEFAULT_BASE;
  const now = opts.now ?? (() => Date.now());

  let cached: { token: string; expiresAtMs: number } | undefined;

  async function installationToken(): Promise<string> {
    const nowMs = now();
    if (cached && cached.expiresAtMs - TOKEN_SKEW_MS > nowMs) return cached.token;

    const res = await opts.fetch(`${base}/app/installations/${opts.installationId}/access_tokens`, {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${appJwt(opts.appId, opts.privateKeyPem, nowMs)}`,
        'x-github-api-version': '2022-11-28',
      },
    });
    if (isRateLimited(res)) throw new GithubRateLimitedError(rateLimitRetrySeconds(res, nowMs));
    if (res.status >= 400) throw new Error(`github token mint failed: ${res.status}`);
    const data = (await res.json()) as { token?: string; expires_at?: string };
    if (!data.token) throw new Error('github token mint returned no token');
    cached = {
      token: data.token,
      expiresAtMs: data.expires_at ? Date.parse(data.expires_at) : nowMs + 3_600_000,
    };
    return cached.token;
  }

  return {
    async conditionalGet(pathOrUrl, etag) {
      const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${base}${pathOrUrl}`;
      const token = await installationToken();
      const nowMs = now();
      const res = await opts.fetch(url, {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
          ...(etag ? { 'if-none-match': etag } : {}),
        },
      });

      if (res.status === 304) return { status: 304 };
      if (isRateLimited(res)) throw new GithubRateLimitedError(rateLimitRetrySeconds(res, nowMs));
      if (res.status >= 400) throw new Error(`github GET failed: ${res.status}`);
      return { status: 200, body: await res.json(), etag: res.headers.get('etag') };
    },
  };
}
