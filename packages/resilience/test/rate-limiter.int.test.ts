import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRedisClient } from '@ghsp/redis';
import type { RedisLike } from '@ghsp/redis';
import { createRateLimiter, computeTokenBucket, type BucketState } from '../src/token-bucket.js';

const url = process.env['REDIS_URL'];
const suite = url ? describe : describe.skip;

suite('createRateLimiter (Redis Lua token bucket)', () => {
  let redis: RedisLike;

  beforeAll(() => {
    redis = createRedisClient(url as string);
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('allows up to capacity then refuses with a positive retry', async () => {
    const limiter = createRateLimiter(redis, `rl-test:${randomUUID()}`);
    const opts = { capacity: 3, refillPerSec: 1 };
    const key = 'chan';
    expect((await limiter.acquire(key, opts)).ok).toBe(true);
    expect((await limiter.acquire(key, opts)).ok).toBe(true);
    expect((await limiter.acquire(key, opts)).ok).toBe(true);
    const denied = await limiter.acquire(key, opts);
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(1000);
  });

  it('refills over wall-clock time', async () => {
    const limiter = createRateLimiter(redis, `rl-test:${randomUUID()}`);
    const opts = { capacity: 1, refillPerSec: 50 }; // refills in ~20ms
    const key = 'chan';
    expect((await limiter.acquire(key, opts)).ok).toBe(true);
    expect((await limiter.acquire(key, opts)).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect((await limiter.acquire(key, opts)).ok).toBe(true);
  });

  it('isolates keys', async () => {
    const limiter = createRateLimiter(redis, `rl-test:${randomUUID()}`);
    const opts = { capacity: 1, refillPerSec: 1 };
    expect((await limiter.acquire('a', opts)).ok).toBe(true);
    expect((await limiter.acquire('b', opts)).ok).toBe(true);
    expect((await limiter.acquire('a', opts)).ok).toBe(false);
  });

  it('agrees with the pure reference over a sequence', async () => {
    // Drive the Lua limiter and the pure function with the same inputs; both must deny at the same
    // point. We fix capacity and a zero refill so wall-clock drift cannot diverge them.
    const limiter = createRateLimiter(redis, `rl-test:${randomUUID()}`);
    const opts = { capacity: 4, refillPerSec: 0 };
    let state: BucketState = { tokens: 4, lastRefillMs: 0 };
    for (let i = 0; i < 6; i++) {
      const live = await limiter.acquire('chan', opts);
      const pure = computeTokenBucket(state, 0, opts);
      state = pure.state;
      expect(live.ok).toBe(pure.allowed);
    }
  });
});
