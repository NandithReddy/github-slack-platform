/**
 * Token-bucket rate limiting (phase 6, acceptance §1/§2).
 *
 * Two layers that must agree:
 *   - `computeTokenBucket` — a pure, side-effect-free reference implementation of the refill/consume
 *     math, unit-tested exhaustively. This is the specification.
 *   - `createRateLimiter` — a Redis-backed limiter that runs the *same* math as a single atomic Lua
 *     script, so many worker instances share one bucket per key. Integration-tested against real
 *     Redis; the Lua mirrors the pure function below.
 */
import type { RedisLike } from '@ghsp/redis';

export interface BucketState {
  /** Tokens available as of `lastRefillMs`. */
  tokens: number;
  /** When `tokens` was last computed (epoch ms). */
  lastRefillMs: number;
}

export interface BucketOptions {
  /** Maximum tokens the bucket holds (burst size). */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
  /** Tokens one request costs. Default 1. */
  cost?: number;
}

export interface BucketResult {
  allowed: boolean;
  /** The new bucket state to persist. */
  state: BucketState;
  /** If not allowed, ms until enough tokens refill for this request; 0 when allowed. */
  retryAfterMs: number;
}

/**
 * Refill the bucket to `nowMs`, then try to consume `cost` tokens. Pure: given the same inputs it
 * returns the same result and never mutates `state`.
 */
export function computeTokenBucket(
  state: BucketState,
  nowMs: number,
  opts: BucketOptions,
): BucketResult {
  const cost = opts.cost ?? 1;
  const elapsedMs = Math.max(0, nowMs - state.lastRefillMs);
  const refilled = Math.min(opts.capacity, state.tokens + (elapsedMs / 1000) * opts.refillPerSec);

  if (refilled >= cost) {
    return {
      allowed: true,
      state: { tokens: refilled - cost, lastRefillMs: nowMs },
      retryAfterMs: 0,
    };
  }

  const deficit = cost - refilled;
  const retryAfterMs =
    opts.refillPerSec > 0
      ? Math.ceil((deficit / opts.refillPerSec) * 1000)
      : Number.POSITIVE_INFINITY;
  return {
    allowed: false,
    state: { tokens: refilled, lastRefillMs: nowMs },
    retryAfterMs,
  };
}

/**
 * Lua mirror of `computeTokenBucket`, executed atomically on Redis. KEYS[1] is the bucket hash;
 * ARGV = nowMs, capacity, refillPerSec, cost, ttlMs. Returns { allowed(0|1), retryAfterMs }.
 *
 * State is stored as two hash fields (`t` tokens, `r` lastRefillMs). The key is given a TTL so idle
 * buckets expire (a fully-refilled bucket carries no state worth keeping).
 */
const BUCKET_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local refill = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])

local data = redis.call('HMGET', key, 't', 'r')
local tokens = tonumber(data[1])
local last = tonumber(data[2])
if tokens == nil then tokens = capacity end
if last == nil then last = now end

local elapsed = now - last
if elapsed < 0 then elapsed = 0 end
local refilled = tokens + (elapsed / 1000) * refill
if refilled > capacity then refilled = capacity end

local allowed = 0
local retry = 0
if refilled >= cost then
  allowed = 1
  refilled = refilled - cost
else
  local deficit = cost - refilled
  if refill > 0 then
    retry = math.ceil((deficit / refill) * 1000)
  else
    retry = -1
  end
end

redis.call('HSET', key, 't', refilled, 'r', now)
redis.call('PEXPIRE', key, ttl)
return { allowed, retry }
`;

export interface AcquireResult {
  ok: boolean;
  /** Ms to wait before retrying; 0 when ok. -1 means never (refill rate 0). */
  retryAfterMs: number;
}

export interface RateLimiter {
  /** Try to consume `cost` (default 1) tokens from the bucket named `key`. */
  acquire(key: string, opts: BucketOptions): Promise<AcquireResult>;
}

/**
 * A multi-instance token-bucket limiter over Redis. `prefix` namespaces the keys (e.g. `rl:chan`).
 * The TTL is sized so an idle bucket (capacity ÷ refill, plus a margin) expires rather than leaking.
 */
export function createRateLimiter(redis: RedisLike, prefix: string): RateLimiter {
  return {
    acquire: async (key, opts) => {
      const cost = opts.cost ?? 1;
      const ttlMs = Math.max(
        1000,
        Math.ceil((opts.capacity / Math.max(opts.refillPerSec, 0.001)) * 1000) * 2,
      );
      const res = (await redis.eval(
        BUCKET_LUA,
        1,
        `${prefix}:${key}`,
        Date.now(),
        opts.capacity,
        opts.refillPerSec,
        cost,
        ttlMs,
      )) as [number, number];
      const retry = Number(res[1]);
      return {
        ok: Number(res[0]) === 1,
        retryAfterMs: retry < 0 ? Number.POSITIVE_INFINITY : retry,
      };
    },
  };
}
