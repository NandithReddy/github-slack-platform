import { describe, it, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import {
  createGithubClient,
  GithubRateLimitedError,
  type FetchLike,
  type MinimalResponse,
} from '../src/client.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function res(status: number, body: unknown, headers: Record<string, string> = {}): MinimalResponse {
  return {
    status,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    json: () => Promise.resolve(body),
  };
}

function fakeFetch(responses: MinimalResponse[]): FetchLike & { urls: string[] } {
  const urls: string[] = [];
  const fn: FetchLike = (url) => {
    urls.push(url);
    return Promise.resolve(responses.shift() ?? res(200, {}));
  };
  return Object.assign(fn, { urls });
}

function client(
  fetch: FetchLike,
  now = () => 1_700_000_000_000,
): ReturnType<typeof createGithubClient> {
  return createGithubClient({
    appId: '12345',
    privateKeyPem: PEM,
    installationId: 42,
    fetch,
    now,
  });
}

describe('github client', () => {
  it('mints an installation token, then returns body + etag on 200', async () => {
    const fetch = fakeFetch([
      res(201, { token: 'ghs_opaque_token', expires_at: '2033-01-01T00:00:00Z' }),
      res(200, { number: 42, state: 'open' }, { etag: 'W/"abc"' }),
    ]);
    const result = await client(fetch).conditionalGet('/repos/acme/web/pulls/42');
    expect(result).toEqual({ status: 200, body: { number: 42, state: 'open' }, etag: 'W/"abc"' });
    expect(fetch.urls[0]).toContain('/app/installations/42/access_tokens');
    expect(fetch.urls[1]).toContain('/repos/acme/web/pulls/42');
  });

  it('returns {status:304} when the etag matches (free on the primary limit)', async () => {
    const fetch = fakeFetch([
      res(201, { token: 'ghs_x', expires_at: '2033-01-01T00:00:00Z' }),
      res(304, {}),
    ]);
    const result = await client(fetch).conditionalGet('/repos/acme/web/pulls/42', 'W/"abc"');
    expect(result).toEqual({ status: 304 });
  });

  it('reuses a cached token across calls (only one mint)', async () => {
    const fetch = fakeFetch([
      res(201, { token: 'ghs_x', expires_at: '2033-01-01T00:00:00Z' }),
      res(200, { a: 1 }, {}),
      res(200, { a: 2 }, {}),
    ]);
    const c = client(fetch);
    await c.conditionalGet('/one');
    await c.conditionalGet('/two');
    const mints = fetch.urls.filter((u) => u.includes('access_tokens'));
    expect(mints).toHaveLength(1);
  });

  it('throws GithubRateLimitedError on a 403 with remaining 0, using x-ratelimit-reset', async () => {
    const fetch = fakeFetch([
      res(201, { token: 'ghs_x', expires_at: '2033-01-01T00:00:00Z' }),
      res(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000030' }),
    ]);
    const err = await client(fetch)
      .conditionalGet('/repos/acme/web/pulls/42')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubRateLimitedError);
    expect((err as GithubRateLimitedError).retryAfterSeconds).toBe(30);
  });
});
