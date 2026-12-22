import { describe, it, expect } from 'vitest';
import { signGitHub, verifyGitHub } from '../src/verify/github.js';

describe('verifyGitHub', () => {
  const secret = "It's a Secret to Everybody";
  const body = Buffer.from('Hello, World!');

  it('matches GitHub official test vector', () => {
    expect(signGitHub(secret, body)).toBe(
      'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
    );
  });

  it('verifies a correct signature', () => {
    expect(verifyGitHub(body, signGitHub(secret, body), secret)).toBe(true);
  });

  it('rejects a tampered body', () => {
    expect(verifyGitHub(Buffer.from('Hello, World?'), signGitHub(secret, body), secret)).toBe(
      false,
    );
  });

  it('rejects a missing signature header', () => {
    expect(verifyGitHub(body, undefined, secret)).toBe(false);
  });

  it('rejects the wrong secret', () => {
    expect(verifyGitHub(body, signGitHub('other-secret', body), secret)).toBe(false);
  });
});
