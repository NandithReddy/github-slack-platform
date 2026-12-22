import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * GitHub webhook signature (RESEARCH §5, confirmed 2026-12-22): `X-Hub-Signature-256` =
 * `sha256=` + HMAC-SHA256(secret, raw body), constant-time compared. The legacy SHA-1
 * `X-Hub-Signature` is never accepted. An absent header fails closed.
 */
export function signGitHub(secret: string, body: Buffer): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

export function verifyGitHub(
  body: Buffer,
  signature256: string | undefined,
  secret: string,
): boolean {
  if (!signature256) return false;
  const expected = Buffer.from(signGitHub(secret, body));
  const actual = Buffer.from(signature256);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}
