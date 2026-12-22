import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Slack request signature (RESEARCH §1, confirmed 2026-12-22): HMAC-SHA256 over the base string
 * `v0:{timestamp}:{raw body}` with the signing secret, hex, `v0=` prefix, constant-time compared.
 * Requests whose timestamp is more than 5 minutes from now are rejected (replay protection).
 */
const FIVE_MINUTES_MS = 5 * 60 * 1000;

export interface SlackVerifyResult {
  ok: boolean;
  reason?: string;
}

export function signSlack(secret: string, timestamp: string, body: Buffer): string {
  const base = Buffer.concat([Buffer.from(`v0:${timestamp}:`), body]);
  return 'v0=' + createHmac('sha256', secret).update(base).digest('hex');
}

export function verifySlack(
  body: Buffer,
  signature: string | undefined,
  timestamp: string | undefined,
  secret: string,
  now: number = Date.now(),
): SlackVerifyResult {
  if (!signature || !timestamp) return { ok: false, reason: 'missing_signature' };

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'bad_timestamp' };
  if (Math.abs(now - ts * 1000) > FIVE_MINUTES_MS) {
    return { ok: false, reason: 'expired_timestamp' };
  }

  const expected = Buffer.from(signSlack(secret, timestamp, body));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length) return { ok: false, reason: 'bad_signature' };
  return timingSafeEqual(expected, actual) ? { ok: true } : { ok: false, reason: 'bad_signature' };
}
