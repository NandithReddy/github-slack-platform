import { describe, it, expect } from 'vitest';
import { signState, verifyState } from '../src/state.js';

const SECRET = 'unit-secret';

describe('install state', () => {
  it('round-trips a signed payload and preserves fields', () => {
    const token = signState(SECRET, { purpose: 'slack_install', tenantId: 'abc' }, { now: 1000 });
    const out = verifyState(SECRET, token, 1000);
    expect(out).toMatchObject({ purpose: 'slack_install', tenantId: 'abc' });
    expect(typeof out?.['nonce']).toBe('string');
  });

  it('rejects a tampered body', () => {
    const token = signState(SECRET, { purpose: 'x' }, { now: 1000 });
    const [body, mac] = token.split('.');
    const forged = `${body}AA.${mac}`;
    expect(verifyState(SECRET, forged, 1000)).toBeNull();
  });

  it('rejects a wrong secret', () => {
    const token = signState(SECRET, { purpose: 'x' }, { now: 1000 });
    expect(verifyState('other-secret', token, 1000)).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = signState(SECRET, { purpose: 'x' }, { now: 1000, ttlMs: 60_000 });
    expect(verifyState(SECRET, token, 1000 + 60_001)).toBeNull();
  });

  it('rejects a malformed token', () => {
    expect(verifyState(SECRET, 'not-a-token', 1000)).toBeNull();
    expect(verifyState(SECRET, 'a.b.c', 1000)).toBeNull();
  });
});
