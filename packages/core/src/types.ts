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

/**
 * Builders for the canonical `resource_key` strings (ARCHITECTURE §9, REVIEW S3-6, phase-3 plan).
 * Keys thread/coalesce events: all events sharing a key edit/reply to one Slack message.
 */
export const resourceKey = {
  pullRequest(org: string, repo: string, number: number): string {
    return `pr:${org}/${repo}#${number}`;
  },
  issue(org: string, repo: string, number: number): string {
    return `issue:${org}/${repo}#${number}`;
  },
  /** Fallback when a check run has no associated PR; key by head SHA. */
  checkRun(org: string, repo: string, headSha: string): string {
    return `checks:${org}/${repo}@${headSha}`;
  },
  /** Fallback when a workflow run has no associated PR; key by run id. */
  workflowRun(org: string, repo: string, runId: string | number): string {
    return `workflow:${org}/${repo}#${runId}`;
  },
  deployment(org: string, repo: string, id: string | number): string {
    return `deployment:${org}/${repo}#${id}`;
  },
  release(org: string, repo: string, tag: string): string {
    return `release:${org}/${repo}#${tag}`;
  },
  push(org: string, repo: string, ref: string): string {
    return `push:${org}/${repo}@${ref}`;
  },
} as const;

/** `<kind>:<owner>/<repo>` then `#<id>` or `@<ref>` — e.g. `pr:acme/web#42`, `push:acme/web@main`. */
export const RESOURCE_KEY_PATTERN = /^[a-z_]+:[^#@\s]+[#@].+$/;

export function isResourceKey(value: string): boolean {
  return RESOURCE_KEY_PATTERN.test(value);
}

/**
 * A GitHub webhook shape reduced to just what `resolveResourceKey` needs. `worker-notify` passes the
 * parsed payload; fields it does not carry are simply absent. Check/workflow events attach to their
 * PR thread when `associatedPrNumber` is present (S3-6).
 */
export interface GithubResourceInput {
  type: string;
  org: string;
  repo: string;
  prNumber?: number | undefined;
  issueNumber?: number | undefined;
  associatedPrNumber?: number | undefined;
  headSha?: string | undefined;
  runId?: string | number | undefined;
  deploymentId?: string | number | undefined;
  releaseTag?: string | undefined;
  ref?: string | undefined;
}

/**
 * Map a GitHub event to its canonical `resource_key` (S3-6). The `type` is the lower_snake event
 * name, optionally dotted (`pull_request.opened`); only its first segment (the event) is used.
 */
export function resolveResourceKey(input: GithubResourceInput): string {
  const { org, repo } = input;
  const event = input.type.split('.')[0] ?? input.type;

  switch (event) {
    case 'pull_request':
    case 'pull_request_review':
    case 'pull_request_review_comment':
      if (input.prNumber === undefined) break;
      return resourceKey.pullRequest(org, repo, input.prNumber);
    case 'issues':
    case 'issue_comment':
      if (input.issueNumber === undefined) break;
      return resourceKey.issue(org, repo, input.issueNumber);
    case 'check_run':
    case 'check_suite':
      if (input.associatedPrNumber !== undefined) {
        return resourceKey.pullRequest(org, repo, input.associatedPrNumber);
      }
      if (input.headSha !== undefined) return resourceKey.checkRun(org, repo, input.headSha);
      break;
    case 'workflow_run':
      if (input.associatedPrNumber !== undefined) {
        return resourceKey.pullRequest(org, repo, input.associatedPrNumber);
      }
      if (input.runId !== undefined) return resourceKey.workflowRun(org, repo, input.runId);
      break;
    case 'deployment':
    case 'deployment_status':
    case 'deployment_protection_rule':
      if (input.deploymentId !== undefined) {
        return resourceKey.deployment(org, repo, input.deploymentId);
      }
      break;
    case 'release':
      if (input.releaseTag !== undefined) return resourceKey.release(org, repo, input.releaseTag);
      break;
    case 'push':
      if (input.ref !== undefined) return resourceKey.push(org, repo, input.ref);
      break;
    default:
      break;
  }
  // Last-resort fallback so every event threads somewhere stable (REVIEW S3-6 default).
  return `repo:${org}/${repo}#${event}`;
}
