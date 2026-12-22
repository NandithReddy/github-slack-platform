import { describe, it, expect } from 'vitest';
import {
  buildEnvelope,
  parseEnvelope,
  safeParseEnvelope,
  ENVELOPE_VERSION,
} from '../src/envelope.js';
import { resourceKey, isResourceKey } from '../src/types.js';

describe('buildEnvelope', () => {
  it('fills ids, timestamp and defaults, then validates', () => {
    const env = buildEnvelope({
      source: 'github',
      type: 'pull_request.opened',
      delivery_id: 'abc-123',
      resource_key: resourceKey.pullRequest('acme', 'web', 42),
      payload_ref: 'inline',
    });
    expect(env.envelope_version).toBe(ENVELOPE_VERSION);
    expect(env.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(env.attempt).toBe(0);
    expect(env.state_version).toBe(0);
    expect(env.tenant_id).toBeNull();
    expect(env.resource_key).toBe('pr:acme/web#42');
    expect(() => parseEnvelope(env)).not.toThrow();
  });

  it('round-trips through JSON and parseEnvelope', () => {
    const env = buildEnvelope({
      source: 'slack',
      type: 'link.shared',
      delivery_id: 'd1',
      resource_key: 'pr:a/b#1',
      payload_ref: 'inline',
    });
    expect(parseEnvelope(JSON.parse(JSON.stringify(env)))).toEqual(env);
  });
});

describe('parseEnvelope', () => {
  it('rejects a malformed envelope', () => {
    const res = safeParseEnvelope({
      source: 'gitlab',
      type: 'x',
      delivery_id: '',
      resource_key: '',
      payload_ref: '',
    });
    expect(res.success).toBe(false);
  });

  it('accepts a single-segment lower_snake type (e.g. push)', () => {
    const env = buildEnvelope({
      source: 'github',
      type: 'push',
      delivery_id: 'd',
      resource_key: 'repo:a/b',
      payload_ref: 'inline',
    });
    expect(env.type).toBe('push');
  });

  it('rejects a non-lower_snake event type', () => {
    expect(() =>
      buildEnvelope({
        source: 'github',
        type: 'NoDot',
        delivery_id: 'd',
        resource_key: 'pr:a/b#1',
        payload_ref: 'inline',
      }),
    ).toThrow();
  });
});

describe('resourceKey', () => {
  it('builds and validates canonical keys', () => {
    expect(resourceKey.issue('o', 'r', 7)).toBe('issue:o/r#7');
    expect(isResourceKey('pr:o/r#7')).toBe(true);
    expect(isResourceKey('nope')).toBe(false);
  });
});
