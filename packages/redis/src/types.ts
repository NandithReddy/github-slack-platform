/**
 * The minimal Redis surface the platform uses (phase 6). Kept small and injected so rate limiting,
 * fairness, coalescing and the unfurl cache test against an in-memory fake, and so the production
 * `ioredis` dependency stays behind one factory. `eval` runs server-side Lua for atomic operations
 * (the token bucket); the fake does not implement it, so Lua paths are covered by integration tests.
 */
export interface SetOptions {
  /** Expire in milliseconds. */
  px?: number;
  /** Expire in seconds. */
  ex?: number;
  /** Only set if the key does not exist. */
  nx?: boolean;
}

export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts?: SetOptions): Promise<'OK' | null>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  pexpire(key: string, ms: number): Promise<number>;
  pttl(key: string): Promise<number>;
  /** Run a Lua script: `eval(script, numKeys, ...keysThenArgs)`. */
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  quit(): Promise<void>;
}
