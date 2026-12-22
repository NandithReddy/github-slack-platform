/**
 * Core domain types shared across services.
 *
 * `resource_key` identifies the GitHub resource an event belongs to, so that all
 * events for one pull request / issue thread and coalesce together (ARCHITECTURE §5, §9).
 */

export type Source = 'github' | 'slack';

export type Priority = 'interactive' | 'notification' | 'bulk';

export const SOURCES: readonly Source[] = ['github', 'slack'] as const;

export const PRIORITIES: readonly Priority[] = ['interactive', 'notification', 'bulk'] as const;

/** Builders for the canonical `resource_key` strings (ARCHITECTURE §9). */
export const resourceKey = {
  pullRequest(org: string, repo: string, number: number): string {
    return `pr:${org}/${repo}#${number}`;
  },
  issue(org: string, repo: string, number: number): string {
    return `issue:${org}/${repo}#${number}`;
  },
  deployment(org: string, repo: string, id: string | number): string {
    return `deployment:${org}/${repo}#${id}`;
  },
  release(org: string, repo: string, tag: string): string {
    return `release:${org}/${repo}#${tag}`;
  },
} as const;

/** `<kind>:<owner>/<repo>#<id>` — e.g. `pr:acme/web#42`. */
export const RESOURCE_KEY_PATTERN = /^[a-z_]+:[^#\s]+#.+$/;

export function isResourceKey(value: string): boolean {
  return RESOURCE_KEY_PATTERN.test(value);
}
