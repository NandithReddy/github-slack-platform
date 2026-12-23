import { describe, it, expect } from 'vitest';
import { Backpressure, createBackpressureGate } from '../src/backpressure.js';
import { createCircuitBreaker } from '../src/circuit-breaker.js';
import type { RateLimiter, BucketOptions } from '../src/token-bucket.js';

/** An in-memory rate limiter running the pure math, so the gate test needs no real Redis. */
function pureLimiter(now: () => number): RateLimiter {
  const states = new Map<string, { tokens: number; lastRefillMs: number }>();
  // Reuse computeTokenBucket by importing lazily to keep the fake tiny.
  return {
    acquire: async (key: string, opts: BucketOptions) => {
      const { computeTokenBucket } = await import('../src/token-bucket.js');
      const prev = states.get(key) ?? { tokens: opts.capacity, lastRefillMs: now() };
      const r = computeTokenBucket(prev, now(), opts);
      states.set(key, r.state);
      return { ok: r.allowed, retryAfterMs: r.retryAfterMs };
    },
  };
}

function makeGate(now: () => number) {
  const breaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 5000, now });
  const gate = createBackpressureGate({
    breaker,
    channelLimiter: pureLimiter(now),
    tenantLimiter: pureLimiter(now),
    channelBucket: { capacity: 1, refillPerSec: 1 },
    tenantBucket: { capacity: 100, refillPerSec: 100 },
    openRetrySeconds: 5,
  });
  return { gate, breaker };
}

describe('createBackpressureGate', () => {
  it('admits within the channel bucket and throttles beyond it', async () => {
    const { gate } = makeGate(() => 1000);
    await expect(gate.check('t1', 'c1')).resolves.toBeUndefined();
    await expect(gate.check('t1', 'c1')).rejects.toBeInstanceOf(Backpressure);
  });

  it('reports a retry delay on the thrown Backpressure', async () => {
    const { gate } = makeGate(() => 1000);
    await gate.check('t1', 'c1');
    const err = await gate.check('t1', 'c1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Backpressure);
    expect((err as Backpressure).retryAfterSeconds).toBe(1); // 1 token/s
  });

  it('isolates channels within one tenant', async () => {
    const { gate } = makeGate(() => 1000);
    await expect(gate.check('t1', 'c1')).resolves.toBeUndefined();
    await expect(gate.check('t1', 'c2')).resolves.toBeUndefined();
  });

  it('refuses all posts while the breaker is open, with the open retry hint', async () => {
    const t = 1000;
    const { gate } = makeGate(() => t);
    gate.recordFailure();
    gate.recordFailure(); // threshold 2 → open
    const err = await gate.check('t1', 'c9').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Backpressure);
    expect((err as Backpressure).retryAfterSeconds).toBe(5);
  });

  it('closes the breaker on a recorded success after cooldown', async () => {
    let t = 1000;
    const { gate, breaker } = makeGate(() => t);
    gate.recordFailure();
    gate.recordFailure();
    expect(breaker.state()).toBe('open');
    t += 5000;
    await expect(gate.check('t1', 'c1')).resolves.toBeUndefined(); // half-open probe admitted
    gate.recordSuccess();
    expect(breaker.state()).toBe('closed');
  });

  it('throttles on the per-tenant bucket even when the channel has tokens', async () => {
    const now = () => 1000;
    const breaker = createCircuitBreaker({ failureThreshold: 5, cooldownMs: 5000, now });
    // Generous channel buckets, but a tenant bucket of capacity 1: the second post for the tenant
    // (to a different channel) is tenant-throttled.
    const gate = createBackpressureGate({
      breaker,
      channelLimiter: pureLimiter(now),
      tenantLimiter: pureLimiter(now),
      channelBucket: { capacity: 100, refillPerSec: 100 },
      tenantBucket: { capacity: 1, refillPerSec: 1 },
      openRetrySeconds: 5,
    });
    await expect(gate.check('t1', 'c1')).resolves.toBeUndefined();
    await expect(gate.check('t1', 'c2')).rejects.toBeInstanceOf(Backpressure);
  });
});
