import { describe, it, expect } from 'vitest';
import { createFakeRedis } from '@ghsp/redis';
import { createConcurrencyLimiter } from '../src/concurrency-limiter.js';

describe('createConcurrencyLimiter', () => {
  it('allows up to the cap and refuses beyond it', async () => {
    const limiter = createConcurrencyLimiter(createFakeRedis(), { cap: 2, leaseMs: 10_000 });
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t1')).toBe(false); // at cap
  });

  it('releasing a slot lets another claim succeed', async () => {
    const limiter = createConcurrencyLimiter(createFakeRedis(), { cap: 1, leaseMs: 10_000 });
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t1')).toBe(false);
    await limiter.release('t1');
    expect(await limiter.acquire('t1')).toBe(true);
  });

  it('isolates tenants from one another', async () => {
    const limiter = createConcurrencyLimiter(createFakeRedis(), { cap: 1, leaseMs: 10_000 });
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t2')).toBe(true); // different tenant, own cap
    expect(await limiter.acquire('t1')).toBe(false);
  });

  it('does not leave the counter negative after over-release', async () => {
    const redis = createFakeRedis();
    const limiter = createConcurrencyLimiter(redis, { cap: 2, leaseMs: 10_000 });
    await limiter.acquire('t1');
    await limiter.release('t1');
    await limiter.release('t1'); // spurious extra release
    // counter cleared, so two fresh claims still succeed
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t1')).toBe(false);
  });

  it('reclaims leaked slots when the lease expires', async () => {
    let t = 0;
    const redis = createFakeRedis(() => t);
    const limiter = createConcurrencyLimiter(redis, { cap: 1, leaseMs: 5000 });
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t1')).toBe(false);
    t += 5001; // lease expires; crashed worker's slot is reclaimed
    expect(await limiter.acquire('t1')).toBe(true);
  });
});
