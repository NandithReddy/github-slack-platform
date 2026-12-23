/**
 * Per-tenant concurrency cap (phase 6, acceptance §4 — fairness S2-1). A worker claims a slot before
 * dispatching a message for a tenant and releases it after; when a tenant is already at its cap the
 * claim fails and the caller requeues, so one tenant's flood backs up in the queue instead of
 * starving others on the shared worker pool.
 *
 * Mechanism: a Redis counter per tenant. `acquire` does INCR and, if that exceeds the cap, DECR and
 * reports failure (claim-and-bound). Each successful claim (re)sets a lease TTL on the counter so a
 * crashed worker's slots are reclaimed automatically rather than leaking forever.
 */
import type { RedisLike } from '@ghsp/redis';

export interface ConcurrencyLimiterOptions {
  /** Max in-flight dispatches per tenant. */
  cap: number;
  /** Safety lease: the counter expires this long after the last claim, freeing leaked slots. */
  leaseMs: number;
  /** Key namespace. Default `conc`. */
  prefix?: string;
}

export interface ConcurrencyLimiter {
  /** Try to claim a slot for `tenantId`. Returns true on success (caller must `release`). */
  acquire(tenantId: string): Promise<boolean>;
  /** Release a previously-claimed slot. Safe to call once per successful `acquire`. */
  release(tenantId: string): Promise<void>;
}

export function createConcurrencyLimiter(
  redis: RedisLike,
  opts: ConcurrencyLimiterOptions,
): ConcurrencyLimiter {
  const prefix = opts.prefix ?? 'conc';
  const keyFor = (tenantId: string): string => `${prefix}:${tenantId}`;

  return {
    acquire: async (tenantId) => {
      const key = keyFor(tenantId);
      const n = await redis.incr(key);
      if (n > opts.cap) {
        await redis.decr(key);
        return false;
      }
      // Refresh the safety lease on every claim so an active tenant's counter never expires
      // mid-flight, while a crashed worker's counter eventually does.
      await redis.pexpire(key, opts.leaseMs);
      return true;
    },
    release: async (tenantId) => {
      const key = keyFor(tenantId);
      const n = await redis.decr(key);
      if (n <= 0) await redis.del(key);
    },
  };
}
