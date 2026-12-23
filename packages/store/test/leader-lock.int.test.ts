import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { createPgPool } from '../src/pg.js';
import { withLeaderLock } from '../src/leader-lock.js';

const connectionString = process.env['DATABASE_URL'];
const suite = connectionString ? describe : describe.skip;

suite('withLeaderLock (Postgres advisory lock)', () => {
  let pool: Pool;
  // A random key per run so parallel test files never collide on the same advisory lock.
  const key = 800_000 + Math.floor(Math.random() * 100_000);

  beforeAll(() => {
    pool = createPgPool({ connectionString: connectionString as string, max: 4 });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('runs fn and reports leadership when the lock is free', async () => {
    let ran = false;
    const was = await withLeaderLock(pool, key, async () => {
      ran = true;
    });
    expect(was).toBe(true);
    expect(ran).toBe(true);
  });

  it('refuses a second holder while the lock is held, then frees it', async () => {
    let innerWasLeader: boolean | undefined;
    const outer = await withLeaderLock(pool, key, async () => {
      // A concurrent attempt on a different connection must fail to acquire.
      innerWasLeader = await withLeaderLock(pool, key, async () => {});
    });
    expect(outer).toBe(true);
    expect(innerWasLeader).toBe(false);

    // Once released, the lock is free again.
    const after = await withLeaderLock(pool, key, async () => {});
    expect(after).toBe(true);
  });

  it('releases the lock even when fn throws', async () => {
    await expect(
      withLeaderLock(pool, key, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    // Lock must be free despite the throw.
    const after = await withLeaderLock(pool, key, async () => {});
    expect(after).toBe(true);
  });
});
