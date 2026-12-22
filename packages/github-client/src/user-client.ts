import type { FetchLike } from './client.js';

/**
 * GitHub actions performed **as the linked user** (ADR 0009, ARCHITECTURE §6): the Slack user's
 * own OAuth token is used, so GitHub's permissions and audit apply. HTTP is injected as `fetch`.
 * Tokens are treated as opaque (RESEARCH §6). Non-idempotent actions (merge) are never auto-retried
 * by callers (ARCHITECTURE §4 Flow B).
 */

/** GitHub refused the action (403/404/422/405/409) — surfaced to the user in plain words. */
export class GithubForbiddenError extends Error {
  constructor(
    readonly status: number,
    readonly githubMessage: string,
  ) {
    super(`github refused the action (${status}): ${githubMessage}`);
    this.name = 'GithubForbiddenError';
  }
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface GithubUserActions {
  approvePullRequest(repo: string, prNumber: number, body?: string): Promise<void>;
  mergePullRequest(
    repo: string,
    prNumber: number,
    method?: MergeMethod,
  ): Promise<{ merged: boolean }>;
  createIssueComment(repo: string, number: number, body: string): Promise<void>;
  rerunWorkflow(repo: string, runId: number): Promise<void>;
}

const DEFAULT_BASE = 'https://api.github.com';

export function createGithubUserActions(opts: {
  token: string;
  fetch: FetchLike;
  baseUrl?: string;
}): GithubUserActions {
  const base = opts.baseUrl ?? DEFAULT_BASE;

  async function call(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const res = await opts.fetch(`${base}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${opts.token}`,
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    if (res.status >= 200 && res.status < 300) {
      return res.status === 204 ? undefined : res.json();
    }
    // Surface GitHub's own message (permission denied, not mergeable, etc.) to the user.
    let message = `status ${res.status}`;
    try {
      const data = (await res.json()) as { message?: string };
      if (data.message) message = data.message;
    } catch {
      /* keep the status-only message */
    }
    throw new GithubForbiddenError(res.status, message);
  }

  return {
    async approvePullRequest(repo, prNumber, body) {
      await call('POST', `/repos/${repo}/pulls/${prNumber}/reviews`, {
        event: 'APPROVE',
        ...(body ? { body } : {}),
      });
    },

    async mergePullRequest(repo, prNumber, method = 'merge') {
      const data = (await call('PUT', `/repos/${repo}/pulls/${prNumber}/merge`, {
        merge_method: method,
      })) as { merged?: boolean };
      return { merged: data?.merged === true };
    },

    async createIssueComment(repo, number, body) {
      await call('POST', `/repos/${repo}/issues/${number}/comments`, { body });
    },

    async rerunWorkflow(repo, runId) {
      await call('POST', `/repos/${repo}/actions/runs/${runId}/rerun`);
    },
  };
}
