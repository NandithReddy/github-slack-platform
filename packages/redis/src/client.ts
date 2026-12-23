import { Redis } from 'ioredis';
import type { RedisLike, SetOptions } from './types.js';

/** Wrap a real `ioredis` connection in the minimal `RedisLike` surface. */
export function createRedisClient(url: string): RedisLike {
  const redis = new Redis(url, { maxRetriesPerRequest: null, lazyConnect: false });
  return {
    get: (key) => redis.get(key),
    set: (key, value, opts?: SetOptions) => {
      const args: (string | number)[] = [];
      if (opts?.px !== undefined) args.push('PX', opts.px);
      else if (opts?.ex !== undefined) args.push('EX', opts.ex);
      if (opts?.nx) args.push('NX');
      // ioredis' overloads don't accept a spread array positionally; apply is the simplest bridge.
      return (redis.set as (...a: unknown[]) => Promise<'OK' | null>)(key, value, ...args);
    },
    del: (...keys) => redis.del(...keys),
    incr: (key) => redis.incr(key),
    decr: (key) => redis.decr(key),
    expire: (key, seconds) => redis.expire(key, seconds),
    pexpire: (key, ms) => redis.pexpire(key, ms),
    pttl: (key) => redis.pttl(key),
    eval: (script, numKeys, ...args) =>
      redis.eval(script, numKeys, ...(args as never[])) as Promise<unknown>,
    quit: async () => {
      await redis.quit();
    },
  };
}
