import type { RedisLike, SetOptions } from './types.js';

/**
 * In-memory `RedisLike` for unit tests. Supports strings, counters and expiry with an injectable
 * clock. `eval` (Lua) is intentionally unsupported — atomic Lua paths (the token bucket) are covered
 * by integration tests against real Redis.
 */
export function createFakeRedis(now: () => number = () => Date.now()): RedisLike {
  const store = new Map<string, { value: string; expiresAtMs: number | undefined }>();

  const live = (key: string): { value: string; expiresAtMs: number | undefined } | undefined => {
    const e = store.get(key);
    if (!e) return undefined;
    if (e.expiresAtMs !== undefined && e.expiresAtMs <= now()) {
      store.delete(key);
      return undefined;
    }
    return e;
  };

  return {
    get: (key) => Promise.resolve(live(key)?.value ?? null),
    set: (key, value, opts?: SetOptions) => {
      if (opts?.nx && live(key)) return Promise.resolve(null);
      let expiresAtMs: number | undefined;
      if (opts?.px !== undefined) expiresAtMs = now() + opts.px;
      else if (opts?.ex !== undefined) expiresAtMs = now() + opts.ex * 1000;
      store.set(key, { value, expiresAtMs });
      return Promise.resolve('OK');
    },
    del: (...keys) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n += 1;
      return Promise.resolve(n);
    },
    incr: (key) => {
      const e = live(key);
      const next = (e ? Number(e.value) : 0) + 1;
      store.set(key, { value: String(next), expiresAtMs: e?.expiresAtMs });
      return Promise.resolve(next);
    },
    decr: (key) => {
      const e = live(key);
      const next = (e ? Number(e.value) : 0) - 1;
      store.set(key, { value: String(next), expiresAtMs: e?.expiresAtMs });
      return Promise.resolve(next);
    },
    expire: (key, seconds) => {
      const e = live(key);
      if (!e) return Promise.resolve(0);
      e.expiresAtMs = now() + seconds * 1000;
      return Promise.resolve(1);
    },
    pexpire: (key, ms) => {
      const e = live(key);
      if (!e) return Promise.resolve(0);
      e.expiresAtMs = now() + ms;
      return Promise.resolve(1);
    },
    pttl: (key) => {
      const e = live(key);
      if (!e) return Promise.resolve(-2);
      if (e.expiresAtMs === undefined) return Promise.resolve(-1);
      return Promise.resolve(Math.max(0, e.expiresAtMs - now()));
    },
    eval: () => Promise.reject(new Error('eval (Lua) is not supported by the fake Redis')),
    quit: () => Promise.resolve(),
  };
}
