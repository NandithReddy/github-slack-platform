import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRedisClient } from '@ghsp/redis';
import type { RedisLike } from '@ghsp/redis';
import { createConcurrencyLimiter } from '../src/concurrency-limiter.js';

const url = process.env['REDIS_URL'];
const suite = url ? describe : describe.skip;

suite('createConcurrencyLimiter (real Redis)', () => {
  let redis: RedisLike;

  beforeAll(() => {
    redis = createRedisClient(url as string);
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('enforces the cap and release across real INCR/DECR', async () => {
    const prefix = `conc-test:${randomUUID()}`;
    const limiter = createConcurrencyLimiter(redis, { cap: 2, leaseMs: 10_000, prefix });
    const t = 't1';
    expect(await limiter.acquire(t)).toBe(true);
    expect(await limiter.acquire(t)).toBe(true);
    expect(await limiter.acquire(t)).toBe(false);
    await limiter.release(t);
    expect(await limiter.acquire(t)).toBe(true);
    await limiter.release(t);
    await limiter.release(t);
  });

  it('reclaims a leaked slot after the lease expires', async () => {
    const prefix = `conc-test:${randomUUID()}`;
    const limiter = createConcurrencyLimiter(redis, { cap: 1, leaseMs: 500, prefix });
    expect(await limiter.acquire('t1')).toBe(true);
    expect(await limiter.acquire('t1')).toBe(false);
    await new Promise((r) => setTimeout(r, 700));
    expect(await limiter.acquire('t1')).toBe(true);
    await limiter.release('t1');
  });
});
