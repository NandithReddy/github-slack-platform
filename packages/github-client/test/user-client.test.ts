import { describe, it, expect } from 'vitest';
import {
  createGithubUserActions,
  GithubForbiddenError,
  type FetchLike,
  type MinimalResponse,
} from '../src/index.js';

function res(status: number, body: unknown): MinimalResponse {
  return { status, headers: { get: () => null }, json: () => Promise.resolve(body) };
}

function fakeFetch(
  responses: MinimalResponse[],
): FetchLike & { calls: { url: string; method: string; body: unknown }[] } {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fn: FetchLike = (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return Promise.resolve(responses.shift() ?? res(200, {}));
  };
  return Object.assign(fn, { calls });
}

const TOKEN = 'gho_user_token';

describe('github user actions (as the linked user)', () => {
  it('approve submits an APPROVE review', async () => {
    const fetch = fakeFetch([res(200, { id: 1 })]);
    await createGithubUserActions({ token: TOKEN, fetch }).approvePullRequest('acme/web', 42);
    expect(fetch.calls[0]?.url).toBe('https://api.github.com/repos/acme/web/pulls/42/reviews');
    expect(fetch.calls[0]?.method).toBe('POST');
    expect(fetch.calls[0]?.body).toMatchObject({ event: 'APPROVE' });
  });

  it('merge PUTs the merge with a method and reports merged', async () => {
    const fetch = fakeFetch([res(200, { merged: true })]);
    const out = await createGithubUserActions({ token: TOKEN, fetch }).mergePullRequest(
      'acme/web',
      42,
      'squash',
    );
    expect(out).toEqual({ merged: true });
    expect(fetch.calls[0]?.url).toBe('https://api.github.com/repos/acme/web/pulls/42/merge');
    expect(fetch.calls[0]?.body).toMatchObject({ merge_method: 'squash' });
  });

  it('comment posts to the issue comments endpoint', async () => {
    const fetch = fakeFetch([res(201, { id: 9 })]);
    await createGithubUserActions({ token: TOKEN, fetch }).createIssueComment(
      'acme/web',
      42,
      'LGTM',
    );
    expect(fetch.calls[0]?.url).toBe('https://api.github.com/repos/acme/web/issues/42/comments');
    expect(fetch.calls[0]?.body).toMatchObject({ body: 'LGTM' });
  });

  it('re-run posts to the workflow rerun endpoint (204)', async () => {
    const fetch = fakeFetch([res(204, undefined)]);
    await createGithubUserActions({ token: TOKEN, fetch }).rerunWorkflow('acme/web', 1234);
    expect(fetch.calls[0]?.url).toBe(
      'https://api.github.com/repos/acme/web/actions/runs/1234/rerun',
    );
  });

  it('surfaces a 403 as GithubForbiddenError with GitHub’s message', async () => {
    const fetch = fakeFetch([res(403, { message: 'Resource not accessible by integration' })]);
    const err = await createGithubUserActions({ token: TOKEN, fetch })
      .mergePullRequest('acme/web', 42)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubForbiddenError);
    expect((err as GithubForbiddenError).status).toBe(403);
    expect((err as GithubForbiddenError).githubMessage).toContain('not accessible');
  });
});
