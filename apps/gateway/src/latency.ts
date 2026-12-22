import { performance } from 'node:perf_hooks';

/** Measure how long an async operation takes, for the ack-latency budget (ARCHITECTURE §8). */
export async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}
