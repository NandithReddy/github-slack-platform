import { describe, it, expect } from 'vitest';
import { computeTokenBucket, type BucketState } from '../src/token-bucket.js';

describe('computeTokenBucket', () => {
  const opts = { capacity: 5, refillPerSec: 1 };

  it('allows and consumes when tokens are available', () => {
    const state: BucketState = { tokens: 5, lastRefillMs: 1000 };
    const r = computeTokenBucket(state, 1000, opts);
    expect(r.allowed).toBe(true);
    expect(r.state.tokens).toBe(4);
    expect(r.retryAfterMs).toBe(0);
  });

  it('does not mutate the input state', () => {
    const state: BucketState = { tokens: 5, lastRefillMs: 1000 };
    computeTokenBucket(state, 1000, opts);
    expect(state.tokens).toBe(5);
    expect(state.lastRefillMs).toBe(1000);
  });

  it('refuses when empty and reports the wait until the next token', () => {
    const state: BucketState = { tokens: 0, lastRefillMs: 1000 };
    const r = computeTokenBucket(state, 1000, opts);
    expect(r.allowed).toBe(false);
    expect(r.state.tokens).toBe(0);
    // need 1 token at 1/sec → 1000ms
    expect(r.retryAfterMs).toBe(1000);
  });

  it('refills over elapsed time, capped at capacity', () => {
    const state: BucketState = { tokens: 0, lastRefillMs: 1000 };
    // 3 seconds later → 3 tokens refilled
    const r = computeTokenBucket(state, 4000, opts);
    expect(r.allowed).toBe(true);
    expect(r.state.tokens).toBeCloseTo(2); // 3 refilled - 1 consumed
  });

  it('caps refill at capacity (no overflow)', () => {
    const state: BucketState = { tokens: 0, lastRefillMs: 0 };
    // 100s later would be 100 tokens but capacity is 5
    const r = computeTokenBucket(state, 100_000, opts);
    expect(r.state.tokens).toBeCloseTo(4); // capped at 5, consumed 1
  });

  it('treats backwards clock as zero elapsed', () => {
    const state: BucketState = { tokens: 2, lastRefillMs: 5000 };
    const r = computeTokenBucket(state, 1000, opts);
    expect(r.allowed).toBe(true);
    expect(r.state.tokens).toBe(1);
    expect(r.state.lastRefillMs).toBe(1000);
  });

  it('honours cost > 1', () => {
    const state: BucketState = { tokens: 3, lastRefillMs: 1000 };
    const r = computeTokenBucket(state, 1000, { capacity: 5, refillPerSec: 1, cost: 2 });
    expect(r.allowed).toBe(true);
    expect(r.state.tokens).toBe(1);
  });

  it('computes retry for a partial deficit with cost > 1', () => {
    const state: BucketState = { tokens: 0.5, lastRefillMs: 1000 };
    const r = computeTokenBucket(state, 1000, { capacity: 5, refillPerSec: 2, cost: 2 });
    expect(r.allowed).toBe(false);
    // deficit 1.5 tokens at 2/sec → 750ms
    expect(r.retryAfterMs).toBe(750);
  });

  it('reports infinite retry when refill is zero and bucket is empty', () => {
    const state: BucketState = { tokens: 0, lastRefillMs: 1000 };
    const r = computeTokenBucket(state, 2000, { capacity: 5, refillPerSec: 0 });
    expect(r.allowed).toBe(false);
    expect(r.retryAfterMs).toBe(Number.POSITIVE_INFINITY);
  });
});
