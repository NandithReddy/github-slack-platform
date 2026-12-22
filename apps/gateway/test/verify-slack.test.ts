import { describe, it, expect } from 'vitest';
import { signSlack, verifySlack } from '../src/verify/slack.js';

describe('verifySlack', () => {
  const secret = 'slack-signing-secret';
  const now = 1_700_000_000_000;
  const ts = String(Math.floor(now / 1000));
  const body = Buffer.from('token=abc&team_id=T1');

  it('accepts a valid signature within the time window', () => {
    expect(verifySlack(body, signSlack(secret, ts, body), ts, secret, now)).toEqual({ ok: true });
  });

  it('rejects an expired timestamp (> 5 min)', () => {
    const oldTs = String(Math.floor(now / 1000) - 600);
    expect(verifySlack(body, signSlack(secret, oldTs, body), oldTs, secret, now)).toEqual({
      ok: false,
      reason: 'expired_timestamp',
    });
  });

  it('rejects a bad signature', () => {
    expect(verifySlack(body, 'v0=deadbeef', ts, secret, now).ok).toBe(false);
  });

  it('rejects a missing signature or timestamp', () => {
    expect(verifySlack(body, undefined, ts, secret, now).ok).toBe(false);
    expect(verifySlack(body, signSlack(secret, ts, body), undefined, secret, now).ok).toBe(false);
  });
});
