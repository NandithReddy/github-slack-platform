/**
 * Event coalescing (phase 6, acceptance §3). A burst of events for one resource (e.g. many rapid
 * updates to the same PR) should converge to ONE current message, not N edits. Each event carries a
 * monotonic state `version`; within a short window the coalescer renders only when it sees a version
 * newer than the last one it let through, and suppresses stale/duplicate versions.
 *
 * Best-effort and multi-instance: the last-rendered version per resource lives in Redis with a short
 * TTL (the dedupe window). After a quiet period the key expires and the next event renders afresh.
 */
import type { RedisLike } from '@ghsp/redis';

export interface CoalescerOptions {
  /** Dedupe window; the per-resource marker expires after this idle time. */
  windowMs: number;
  /** Key namespace. Default `coalesce`. */
  prefix?: string;
}

export interface Coalescer {
  /**
   * Whether an event at `version` for `key` should be rendered now. Returns true for a version newer
   * than the last rendered within the window (and records it); false for a stale/duplicate version.
   */
  shouldRender(key: string, version: number): Promise<boolean>;
}

export function createCoalescer(redis: RedisLike, opts: CoalescerOptions): Coalescer {
  const prefix = opts.prefix ?? 'coalesce';
  return {
    shouldRender: async (key, version) => {
      const redisKey = `${prefix}:${key}`;
      const prev = await redis.get(redisKey);
      if (prev !== null && version <= Number(prev)) return false;
      await redis.set(redisKey, String(version), { px: opts.windowMs });
      return true;
    },
  };
}
