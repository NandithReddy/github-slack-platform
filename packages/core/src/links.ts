/**
 * Parse a GitHub web URL into the resource it points at, for link unfurling (phase 5, Flow C).
 * Pure and total: anything that is not a recognized GitHub resource URL returns `undefined`, so the
 * unfurl worker simply skips it. Only github.com web URLs are recognized (not api.github.com).
 */

export type GithubLinkKind = 'pull' | 'issue' | 'commit' | 'repo';

export interface GithubLink {
  owner: string;
  repo: string;
  kind: GithubLinkKind;
  /** Set for `pull` and `issue`. */
  number?: number | undefined;
  /** Set for `commit` (the full or abbreviated SHA). */
  sha?: string | undefined;
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const SHA_RE = /^[0-9a-fA-F]{7,40}$/;

/** `pull_request.html_url` uses `/pull/`, but people also paste `/pulls/`; accept both. */
function kindFromSegment(segment: string): GithubLinkKind | undefined {
  if (segment === 'pull' || segment === 'pulls') return 'pull';
  if (segment === 'issues') return 'issue';
  if (segment === 'commit' || segment === 'commits') return 'commit';
  return undefined;
}

export function parseGithubUrl(raw: string): GithubLink | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return undefined;

  const parts = url.pathname.split('/').filter(Boolean);
  const [owner, repo, segment, ref] = parts;
  if (!owner || !repo || !OWNER_RE.test(owner) || !REPO_RE.test(repo)) return undefined;

  // Bare repo (…/owner/repo).
  if (parts.length === 2) return { owner, repo, kind: 'repo' };

  if (!segment || !ref) return undefined;
  const kind = kindFromSegment(segment);
  if (!kind) return undefined;

  if (kind === 'commit') {
    if (!SHA_RE.test(ref)) return undefined;
    return { owner, repo, kind, sha: ref };
  }
  // pull / issue — a positive integer.
  if (!/^[1-9][0-9]*$/.test(ref)) return undefined;
  return { owner, repo, kind, number: Number(ref) };
}
