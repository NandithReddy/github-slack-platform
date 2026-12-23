/**
 * Backpressure gate for the Slack-posting path (phase 6, acceptance §1/§2/§5). Combines the three
 * admission controls a worker applies before it posts to a channel:
 *   - a per-downstream circuit breaker (while open, nothing is admitted);
 *   - a per-channel token bucket (~1 post/s/channel);
 *   - a per-tenant token bucket (caps a tenant's total outbound calls).
 *
 * When any control refuses, `check` throws `Backpressure` with a retry delay; the worker handles it
 * exactly like a Slack 429 — requeue the message with that visibility delay, never drop it. The gate
 * is deliberately Slack-agnostic: the caller decides which thrown errors count as breaker failures
 * (a 429 is throttling, not an outage) by choosing when to call `recordFailure`.
 */
import type { CircuitBreaker } from './circuit-breaker.js';
import type { RateLimiter, BucketOptions } from './token-bucket.js';

/** Thrown by the gate when a post may not proceed right now. */
export class Backpressure extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`backpressure: retry after ${retryAfterSeconds}s`);
    this.name = 'Backpressure';
  }
}

export interface BackpressureGateOptions {
  breaker: CircuitBreaker;
  channelLimiter: RateLimiter;
  tenantLimiter: RateLimiter;
  channelBucket: BucketOptions;
  tenantBucket: BucketOptions;
  /** Retry hint (seconds) when the breaker is open. Typically the breaker cooldown. */
  openRetrySeconds: number;
}

export interface BackpressureGate {
  /** Admit one post for (tenant, channel) or throw `Backpressure`. */
  check(tenantId: string, channelId: string): Promise<void>;
  /** A downstream call succeeded (closes/keeps-closed the breaker). */
  recordSuccess(): void;
  /** A downstream call failed in a way that should count toward opening the breaker. */
  recordFailure(): void;
}

function retrySeconds(retryAfterMs: number, fallback: number): number {
  if (!Number.isFinite(retryAfterMs)) return fallback;
  return Math.max(1, Math.ceil(retryAfterMs / 1000));
}

export function createBackpressureGate(opts: BackpressureGateOptions): BackpressureGate {
  return {
    check: async (tenantId, channelId) => {
      if (!opts.breaker.canRequest()) {
        throw new Backpressure(opts.openRetrySeconds);
      }
      const chan = await opts.channelLimiter.acquire(channelId, opts.channelBucket);
      if (!chan.ok) {
        throw new Backpressure(retrySeconds(chan.retryAfterMs, opts.openRetrySeconds));
      }
      const tenant = await opts.tenantLimiter.acquire(tenantId, opts.tenantBucket);
      if (!tenant.ok) {
        throw new Backpressure(retrySeconds(tenant.retryAfterMs, opts.openRetrySeconds));
      }
    },
    recordSuccess: () => opts.breaker.onSuccess(),
    recordFailure: () => opts.breaker.onFailure(),
  };
}
