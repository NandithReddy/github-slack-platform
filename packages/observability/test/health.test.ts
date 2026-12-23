import { describe, it, expect } from 'vitest';
import { createHealth } from '../src/health.js';

describe('createHealth', () => {
  it('liveness is always ok', () => {
    const h = createHealth({});
    expect(h.liveness()).toEqual({ ok: true });
  });

  it('readiness is ok when every check passes', async () => {
    const h = createHealth({
      postgres: () => Promise.resolve(true),
      redis: () => Promise.resolve(true),
    });
    const r = await h.readiness();
    expect(r.ok).toBe(true);
    expect(r.checks).toEqual({ postgres: true, redis: true });
  });

  it('readiness is not ok when any check fails', async () => {
    const h = createHealth({
      postgres: () => Promise.resolve(true),
      redis: () => Promise.resolve(false),
    });
    const r = await h.readiness();
    expect(r.ok).toBe(false);
    expect(r.checks).toEqual({ postgres: true, redis: false });
  });

  it('a throwing check counts as not-ready, not a crash', async () => {
    const h = createHealth({
      sqs: () => Promise.reject(new Error('connection refused')),
    });
    const r = await h.readiness();
    expect(r.ok).toBe(false);
    expect(r.checks['sqs']).toBe(false);
  });

  it('empty checks are trivially ready', async () => {
    const r = await createHealth({}).readiness();
    expect(r.ok).toBe(true);
    expect(r.checks).toEqual({});
  });
});
