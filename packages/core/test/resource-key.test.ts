import { describe, it, expect } from 'vitest';
import { resourceKey, resolveResourceKey, isResourceKey } from '../src/types.js';

describe('resourceKey builders', () => {
  it('builds canonical keys for each kind', () => {
    expect(resourceKey.pullRequest('acme', 'web', 42)).toBe('pr:acme/web#42');
    expect(resourceKey.issue('acme', 'web', 7)).toBe('issue:acme/web#7');
    expect(resourceKey.checkRun('acme', 'web', 'abc123')).toBe('checks:acme/web@abc123');
    expect(resourceKey.workflowRun('acme', 'web', 99)).toBe('workflow:acme/web#99');
    expect(resourceKey.deployment('acme', 'web', 5)).toBe('deployment:acme/web#5');
    expect(resourceKey.release('acme', 'web', 'v1.2.0')).toBe('release:acme/web#v1.2.0');
    expect(resourceKey.push('acme', 'web', 'refs/heads/main')).toBe(
      'push:acme/web@refs/heads/main',
    );
  });

  it('accepts both `#id` and `@ref` separators as valid keys', () => {
    expect(isResourceKey('pr:acme/web#42')).toBe(true);
    expect(isResourceKey('push:acme/web@main')).toBe(true);
    expect(isResourceKey('not-a-key')).toBe(false);
  });
});

describe('resolveResourceKey (S3-6)', () => {
  it('keys PR and review events to the PR', () => {
    expect(
      resolveResourceKey({ type: 'pull_request.opened', org: 'acme', repo: 'web', prNumber: 42 }),
    ).toBe('pr:acme/web#42');
    expect(
      resolveResourceKey({
        type: 'pull_request_review.submitted',
        org: 'acme',
        repo: 'web',
        prNumber: 42,
      }),
    ).toBe('pr:acme/web#42');
  });

  it('keys issue events to the issue', () => {
    expect(
      resolveResourceKey({ type: 'issues.opened', org: 'acme', repo: 'web', issueNumber: 7 }),
    ).toBe('issue:acme/web#7');
  });

  it('attaches check_run to the PR thread when an associated PR is present', () => {
    expect(
      resolveResourceKey({
        type: 'check_run.completed',
        org: 'acme',
        repo: 'web',
        associatedPrNumber: 42,
        headSha: 'deadbeef',
      }),
    ).toBe('pr:acme/web#42');
  });

  it('falls back to a head-SHA key for a check_run with no PR', () => {
    expect(
      resolveResourceKey({
        type: 'check_run.completed',
        org: 'acme',
        repo: 'web',
        headSha: 'deadbeef',
      }),
    ).toBe('checks:acme/web@deadbeef');
  });

  it('attaches workflow_run to the PR thread, else keys by run id', () => {
    expect(
      resolveResourceKey({
        type: 'workflow_run.completed',
        org: 'acme',
        repo: 'web',
        associatedPrNumber: 3,
      }),
    ).toBe('pr:acme/web#3');
    expect(
      resolveResourceKey({ type: 'workflow_run.completed', org: 'acme', repo: 'web', runId: 99 }),
    ).toBe('workflow:acme/web#99');
  });

  it('keys deployment, release and push', () => {
    expect(
      resolveResourceKey({ type: 'deployment_status', org: 'acme', repo: 'web', deploymentId: 5 }),
    ).toBe('deployment:acme/web#5');
    expect(
      resolveResourceKey({ type: 'release.published', org: 'acme', repo: 'web', releaseTag: 'v1' }),
    ).toBe('release:acme/web#v1');
    expect(
      resolveResourceKey({ type: 'push', org: 'acme', repo: 'web', ref: 'refs/heads/main' }),
    ).toBe('push:acme/web@refs/heads/main');
  });

  it('falls back to a stable repo-scoped key when fields are missing', () => {
    expect(resolveResourceKey({ type: 'star.created', org: 'acme', repo: 'web' })).toBe(
      'repo:acme/web#star',
    );
    // A PR event missing its number must not throw; it uses the fallback.
    expect(resolveResourceKey({ type: 'pull_request.opened', org: 'acme', repo: 'web' })).toBe(
      'repo:acme/web#pull_request',
    );
  });
});
