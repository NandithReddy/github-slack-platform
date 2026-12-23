import { describe, it, expect, vi } from 'vitest';
import { createScheduler, type LeaderGate, type Logger } from '../src/scheduler.js';

const silentLogger: Logger = { info: () => {}, error: () => {} };

/** A leader gate that always runs the work (this instance is leader). */
const leader: LeaderGate = async (work) => {
  await work();
  return true;
};

/** A leader gate that never runs the work (another instance is leader). */
const follower: LeaderGate = async () => false;

describe('createScheduler', () => {
  it('runs a job only once its interval has elapsed', async () => {
    const t = 0;
    const fn = vi.fn(async () => {});
    const s = createScheduler({ leaderLock: leader, now: () => t, logger: silentLogger });
    s.register('sweep', 1000, fn);

    expect(await s.runDue(500)).toEqual([]); // not yet due (registered at t=0)
    expect(fn).not.toHaveBeenCalled();

    expect(await s.runDue(1000)).toEqual(['sweep']);
    expect(fn).toHaveBeenCalledTimes(1);

    expect(await s.runDue(1500)).toEqual([]); // ran at 1000, interval not elapsed
    expect(await s.runDue(2000)).toEqual(['sweep']);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not run jobs when this instance is not the leader', async () => {
    const fn = vi.fn(async () => {});
    const s = createScheduler({ leaderLock: follower, now: () => 0, logger: silentLogger });
    s.register('sweep', 1000, fn);
    expect(await s.runDue(10_000)).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it('runs multiple due jobs in one tick', async () => {
    const a = vi.fn(async () => {});
    const b = vi.fn(async () => {});
    const s = createScheduler({ leaderLock: leader, now: () => 0, logger: silentLogger });
    s.register('a', 1000, a);
    s.register('b', 2000, b);
    const ran = await s.runDue(2000);
    expect(ran.sort()).toEqual(['a', 'b']);
  });

  it('isolates a failing job and still advances its schedule', async () => {
    const errors: string[] = [];
    const logger: Logger = { info: () => {}, error: (o) => errors.push(String(o['job'])) };
    const bad = vi.fn(async () => {
      throw new Error('boom');
    });
    const good = vi.fn(async () => {});
    const s = createScheduler({ leaderLock: leader, now: () => 0, logger });
    s.register('bad', 1000, bad);
    s.register('good', 1000, good);
    const ran = await s.runDue(1000);
    expect(ran).toEqual(['good']); // bad threw, not counted as run
    expect(good).toHaveBeenCalledTimes(1);
    expect(errors).toEqual(['bad']);
  });
});
