import { describe, it, expect } from 'vitest';
import { createGithubReader, type FetchLike, type MinimalResponse } from '../src/index.js';

function res(status: number, body: unknown): MinimalResponse {
  return { status, headers: { get: () => null }, json: () => Promise.resolve(body) };
}

function fakeFetch(
  responses: MinimalResponse[],
): FetchLike & { calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn: FetchLike = (url, init) => {
    calls.push({ url, headers: init.headers });
    return Promise.resolve(responses.shift() ?? res(200, {}));
  };
  return Object.assign(fn, { calls });
}

describe('github reader (unfurl)', () => {
  it('reads a pull request as the linked user and reports merged', async () => {
    const fetch = fakeFetch([
      res(200, {
        html_url: 'https://github.com/acme/web/pull/42',
        title: 'Add widget',
        state: 'closed',
        merged: true,
        user: { login: 'octocat' },
      }),
    ]);
    const item = await createGithubReader({ token: 'gho_x', fetch }).getPullRequest('acme/web', 42);
    expect(item).toMatchObject({
      kind: 'pull',
      title: 'Add widget',
      state: 'merged',
      author: 'octocat',
      number: 42,
    });
    expect(fetch.calls[0]?.url).toBe('https://api.github.com/repos/acme/web/pulls/42');
    expect(fetch.calls[0]?.headers['authorization']).toBe('Bearer gho_x');
  });

  it('reads an issue', async () => {
    const fetch = fakeFetch([
      res(200, {
        html_url: 'https://github.com/acme/web/issues/7',
        title: 'Bug',
        state: 'open',
        user: { login: 'dev' },
      }),
    ]);
    const item = await createGithubReader({ token: 'gho_x', fetch }).getIssue('acme/web', 7);
    expect(item).toMatchObject({ kind: 'issue', title: 'Bug', state: 'open', number: 7 });
  });

  it('reads a commit (first message line as title)', async () => {
    const fetch = fakeFetch([
      res(200, {
        html_url: 'https://github.com/acme/web/commit/abc1234',
        commit: { message: 'Fix thing\n\ndetail', author: { name: 'Nerd' } },
        author: { login: 'nerd' },
      }),
    ]);
    const item = await createGithubReader({ token: 'gho_x', fetch }).getCommit(
      'acme/web',
      'abc1234',
    );
    expect(item).toMatchObject({
      kind: 'commit',
      title: 'Fix thing',
      author: 'nerd',
      sha: 'abc1234',
    });
  });

  it('maps 404 (missing or private-without-access) to not_found', async () => {
    const fetch = fakeFetch([res(404, { message: 'Not Found' })]);
    expect(
      await createGithubReader({ token: 'gho_x', fetch }).getPullRequest('acme/secret', 1),
    ).toBe('not_found');
  });

  it('omits the auth header when no token is given (public-only probing)', async () => {
    const fetch = fakeFetch([
      res(200, { html_url: 'u', title: 't', state: 'open', user: { login: 'a' } }),
    ]);
    await createGithubReader({ fetch }).getIssue('acme/web', 1);
    expect(fetch.calls[0]?.headers['authorization']).toBeUndefined();
  });
});
