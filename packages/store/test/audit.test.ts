import { describe, it, expect } from 'vitest';
import { computeAuditHash, AUDIT_GENESIS, type AuditHashFields } from '../src/audit.js';

const base: AuditHashFields = {
  tenantId: 't1',
  actor: 'U1',
  action: 'merge',
  target: 'acme/web#42',
  outcome: 'allowed',
  requestId: 'req-1',
  at: '2026-12-23T00:00:00.000Z',
};

describe('computeAuditHash', () => {
  it('is deterministic for the same inputs', () => {
    expect(computeAuditHash(AUDIT_GENESIS, base)).toBe(computeAuditHash(AUDIT_GENESIS, base));
  });

  it('produces a 64-char hex SHA-256 digest', () => {
    expect(computeAuditHash(AUDIT_GENESIS, base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when the predecessor hash changes (chaining)', () => {
    const a = computeAuditHash(AUDIT_GENESIS, base);
    const b = computeAuditHash('deadbeef', base);
    expect(a).not.toBe(b);
  });

  it('changes when any committed field changes', () => {
    const ref = computeAuditHash(AUDIT_GENESIS, base);
    for (const mut of [
      { ...base, actor: 'U2' },
      { ...base, action: 'approve' },
      { ...base, target: 'acme/web#43' },
      { ...base, outcome: 'refused' },
      { ...base, requestId: 'req-2' },
      { ...base, at: '2026-12-23T00:00:00.001Z' },
      { ...base, tenantId: 't2' },
    ]) {
      expect(computeAuditHash(AUDIT_GENESIS, mut)).not.toBe(ref);
    }
  });

  it('does not confuse adjacent fields (no delimiter ambiguity)', () => {
    const x = computeAuditHash(AUDIT_GENESIS, { ...base, action: 'a', target: 'bc' });
    const y = computeAuditHash(AUDIT_GENESIS, { ...base, action: 'ab', target: 'c' });
    expect(x).not.toBe(y);
  });

  it('handles null fields distinctly from empty strings', () => {
    const withNull = computeAuditHash(AUDIT_GENESIS, { ...base, target: null });
    const withEmpty = computeAuditHash(AUDIT_GENESIS, { ...base, target: '' });
    expect(withNull).not.toBe(withEmpty);
  });
});
