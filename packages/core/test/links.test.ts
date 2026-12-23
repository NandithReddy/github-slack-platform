import { describe, it, expect } from 'vitest';
import { parseGithubUrl, DEPLOY_ACTION_IDS, isDeployActionId } from '../src/index.js';

describe('parseGithubUrl', () => {
  it('parses a pull request URL', () => {
    expect(parseGithubUrl('https://github.com/acme/web/pull/42')).toEqual({
      owner: 'acme',
      repo: 'web',
      kind: 'pull',
      number: 42,
    });
  });

  it('parses an issue URL', () => {
    expect(parseGithubUrl('https://github.com/acme/web/issues/7')).toEqual({
      owner: 'acme',
      repo: 'web',
      kind: 'issue',
      number: 7,
    });
  });

  it('parses a commit URL (full and abbreviated SHA)', () => {
    expect(
      parseGithubUrl('https://github.com/acme/web/commit/abcdef1234567890abcdef1234567890abcdef12'),
    ).toMatchObject({
      kind: 'commit',
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
    });
    expect(parseGithubUrl('https://github.com/acme/web/commit/abcdef1')).toMatchObject({
      kind: 'commit',
      sha: 'abcdef1',
    });
  });

  it('parses a bare repo URL', () => {
    expect(parseGithubUrl('https://github.com/acme/web')).toEqual({
      owner: 'acme',
      repo: 'web',
      kind: 'repo',
    });
  });

  it('accepts www. and trailing junk paths that resolve to a repo', () => {
    expect(parseGithubUrl('https://www.github.com/acme/web')).toMatchObject({ kind: 'repo' });
  });

  it('tolerates query strings and fragments', () => {
    expect(parseGithubUrl('https://github.com/acme/web/pull/42?diff=split#r1')).toMatchObject({
      kind: 'pull',
      number: 42,
    });
  });

  it('rejects non-github hosts and non-resource URLs', () => {
    expect(parseGithubUrl('https://gitlab.com/acme/web/pull/1')).toBeUndefined();
    expect(parseGithubUrl('https://api.github.com/repos/acme/web')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/web/pull/0')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/web/pull/abc')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/web/commit/xyz')).toBeUndefined();
    expect(parseGithubUrl('not a url')).toBeUndefined();
  });
});

describe('deploy action ids', () => {
  it('identifies deploy action ids', () => {
    expect(isDeployActionId(DEPLOY_ACTION_IDS.approve)).toBe(true);
    expect(isDeployActionId(DEPLOY_ACTION_IDS.reject)).toBe(true);
    expect(isDeployActionId('gh_approve')).toBe(false);
  });
});
