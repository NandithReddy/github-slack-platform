import type { FetchLike } from './client.js';

/**
 * Read-only GitHub fetches for link unfurling (phase 5, Flow C). Works with the pasting user's
 * token, an installation token, or **no token** (public content only). A `404` — which GitHub also
 * returns for private resources the caller cannot see — is returned as the value `'not_found'`, not
 * thrown, so the unfurl worker can decide between a card and a "connect GitHub" prompt (D-10).
 */

export interface RepoItem {
  kind: 'pull' | 'issue' | 'commit';
  repo: string;
  url: string;
  title: string;
  author: string | undefined;
  /** `open` / `closed` / `merged` for pulls and issues; undefined for commits. */
  state: string | undefined;
  number: number | undefined;
  sha: string | undefined;
}

export interface GithubReader {
  getPullRequest(repo: string, prNumber: number): Promise<RepoItem | 'not_found'>;
  getIssue(repo: string, number: number): Promise<RepoItem | 'not_found'>;
  getCommit(repo: string, sha: string): Promise<RepoItem | 'not_found'>;
}

const DEFAULT_BASE = 'https://api.github.com';

export function createGithubReader(opts: {
  token?: string | undefined;
  fetch: FetchLike;
  baseUrl?: string;
}): GithubReader {
  const base = opts.baseUrl ?? DEFAULT_BASE;

  async function get(path: string): Promise<Record<string, unknown> | 'not_found'> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    };
    if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
    const res = await opts.fetch(`${base}${path}`, { method: 'GET', headers });
    if (res.status === 404) return 'not_found';
    if (res.status < 200 || res.status >= 300) throw new Error(`github GET failed: ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  return {
    async getPullRequest(repo, prNumber) {
      const data = await get(`/repos/${repo}/pulls/${prNumber}`);
      if (data === 'not_found') return 'not_found';
      const merged = data['merged'] === true;
      return {
        kind: 'pull',
        repo,
        url: str(data['html_url']) ?? `https://github.com/${repo}/pull/${prNumber}`,
        title: str(data['title']) ?? `#${prNumber}`,
        author: login(data['user']),
        state: merged ? 'merged' : str(data['state']),
        number: prNumber,
        sha: undefined,
      };
    },

    async getIssue(repo, number) {
      const data = await get(`/repos/${repo}/issues/${number}`);
      if (data === 'not_found') return 'not_found';
      return {
        kind: 'issue',
        repo,
        url: str(data['html_url']) ?? `https://github.com/${repo}/issues/${number}`,
        title: str(data['title']) ?? `#${number}`,
        author: login(data['user']),
        state: str(data['state']),
        number,
        sha: undefined,
      };
    },

    async getCommit(repo, sha) {
      const data = await get(`/repos/${repo}/commits/${sha}`);
      if (data === 'not_found') return 'not_found';
      const commit = asObj(data['commit']);
      const message = str(commit?.['message']) ?? sha;
      return {
        kind: 'commit',
        repo,
        url: str(data['html_url']) ?? `https://github.com/${repo}/commit/${sha}`,
        title: message.split('\n')[0] ?? sha,
        author: login(data['author']) ?? str(asObj(commit?.['author'])?.['name']),
        state: undefined,
        number: undefined,
        sha,
      };
    },
  };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined;
}

function login(v: unknown): string | undefined {
  return str(asObj(v)?.['login']);
}
