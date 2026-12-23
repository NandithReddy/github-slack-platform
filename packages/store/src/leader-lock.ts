import type { Pool } from 'pg';

/**
 * Run `fn` only if this process can acquire the Postgres session advisory lock `key`, then release
 * it (phase 6, acceptance §7 — durable scheduler leadership). Returns true when the lock was held
 * and `fn` ran, false when another instance holds it.
 *
 * `pg_try_advisory_lock` is non-blocking and per-connection, so we grab a dedicated connection, try
 * the lock, run `fn` while holding it, and unlock in `finally` on the same connection. Taking the
 * lock per tick (rather than holding one for the scheduler's lifetime) keeps reconnect handling
 * trivial: whoever wins the next tick is leader for that tick.
 */
export async function withLeaderLock(
  pool: Pool,
  key: number,
  fn: () => Promise<void>,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    const res = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [key],
    );
    if (!res.rows[0]?.locked) return false;
    try {
      await fn();
      return true;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [key]);
    }
  } finally {
    client.release();
  }
}
