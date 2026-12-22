import { obj, str, num } from '../payload.js';

/** `<event>.<action>` when the payload has an action, else just `<event>` (e.g. `push`, `ping`). */
export function gitHubEventType(event: string, payload: Record<string, unknown>): string {
  const action = str(payload['action']);
  return action ? `${event}.${action}` : event;
}

/**
 * Canonical `resource_key` for threading/coalescing (ARCHITECTURE §9). PR and issue events get a
 * precise key; a comment on a PR arrives as an `issue` with a `pull_request` link and maps to the
 * PR. Other events use a `repo:` fallback until phase 3 finalizes the scheme (REVIEW S3-6).
 */
export function resolveGitHubResourceKey(event: string, payload: Record<string, unknown>): string {
  const repo = obj(payload['repository']);
  const full = str(repo?.['full_name']) ?? 'unknown/unknown';

  const pr = obj(payload['pull_request']);
  if (pr) {
    const n = num(pr['number']);
    if (n !== undefined) return `pr:${full}#${n}`;
  }

  const issue = obj(payload['issue']);
  if (issue) {
    const n = num(issue['number']);
    if (n !== undefined) {
      return obj(issue['pull_request']) ? `pr:${full}#${n}` : `issue:${full}#${n}`;
    }
  }

  const deployment = obj(payload['deployment']);
  if (deployment) {
    const id = num(deployment['id']) ?? str(deployment['id']);
    if (id !== undefined) return `deployment:${full}#${id}`;
  }

  const release = obj(payload['release']);
  if (release) {
    const tag = str(release['tag_name']);
    if (tag) return `release:${full}#${tag}`;
  }

  return `repo:${full}`;
}
