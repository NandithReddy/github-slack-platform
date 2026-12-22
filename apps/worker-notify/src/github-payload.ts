import { obj, str, num, bool, arr } from './payload.js';

/**
 * The pull-request state the renderer needs, extracted from a webhook payload. We render from the
 * event's current state (ARCHITECTURE §4, REVIEW S1-4), so `status` is derived from the PR fields
 * plus the triggering event (e.g. a review's `approved`).
 */
export type PrStatus = 'draft' | 'open' | 'approved' | 'changes_requested' | 'merged' | 'closed';

export interface PrState {
  org: string;
  repo: string;
  /** `org/repo`. */
  fullName: string;
  number: number;
  title: string;
  url: string;
  author: string;
  status: PrStatus;
  baseRef: string;
  labels: string[];
  /** Monotonic version for the state-version guard (epoch ms of the PR's last update). */
  stateVersionMs: number;
}

/**
 * Extract PR state from a `pull_request*` / `pull_request_review*` payload. Returns `undefined` if
 * the payload is not a PR event. `eventType` is the envelope type (e.g. `pull_request_review.submitted`).
 */
export function extractPullRequest(
  payload: Record<string, unknown>,
  eventType: string,
): PrState | undefined {
  const pr = obj(payload['pull_request']);
  const repository = obj(payload['repository']);
  if (!pr || !repository) return undefined;

  const number = num(pr['number']);
  const fullName = str(repository['full_name']);
  if (number === undefined || !fullName) return undefined;
  const [org, repo] = fullName.split('/');
  if (!org || !repo) return undefined;

  const labels = (arr(pr['labels']) ?? [])
    .map((l) => str(obj(l)?.['name']))
    .filter((n): n is string => n !== undefined);

  const mergedAt = str(pr['merged_at']);
  const updatedAt = str(pr['updated_at']);
  const stateVersionMs = Math.max(
    mergedAt ? Date.parse(mergedAt) : 0,
    updatedAt ? Date.parse(updatedAt) : 0,
  );

  return {
    org,
    repo,
    fullName,
    number,
    title: str(pr['title']) ?? `#${number}`,
    url: str(pr['html_url']) ?? '',
    author: str(obj(pr['user'])?.['login']) ?? 'unknown',
    status: deriveStatus(payload, pr, eventType),
    baseRef: str(obj(pr['base'])?.['ref']) ?? '',
    labels,
    stateVersionMs: Number.isFinite(stateVersionMs) ? stateVersionMs : 0,
  };
}

function deriveStatus(
  payload: Record<string, unknown>,
  pr: Record<string, unknown>,
  eventType: string,
): PrStatus {
  if (bool(pr['merged']) === true || str(pr['merged_at'])) return 'merged';
  if (str(pr['state']) === 'closed') return 'closed';

  if (eventType.startsWith('pull_request_review')) {
    const reviewState = str(obj(payload['review'])?.['state']);
    if (reviewState === 'approved') return 'approved';
    if (reviewState === 'changes_requested') return 'changes_requested';
  }

  if (bool(pr['draft']) === true) return 'draft';
  return 'open';
}

/** Does this PR pass a subscription's filters (branch / author / label)? Absent filters pass. */
export function matchesFilters(filters: Record<string, unknown>, pr: PrState): boolean {
  const branch = str(filters['branch']);
  if (branch !== undefined && branch !== pr.baseRef) return false;

  const author = str(filters['author']);
  if (author !== undefined && author !== pr.author) return false;

  const label = str(filters['label']);
  if (label !== undefined && !pr.labels.includes(label)) return false;

  return true;
}
