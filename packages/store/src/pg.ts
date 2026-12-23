import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import { MIGRATIONS, type Migration } from './migrations.js';

// `pg` is CommonJS; a named value import (`import { Pool }`) fails under Node's ESM loader at
// runtime ("does not provide an export named 'Pool'"). Import the default and destructure the
// constructor. The type-only `Pool`/`PoolClient` imports above are erased at compile time.
const { Pool: PgPool } = pg;

export interface PgOptions {
  connectionString: string;
  max?: number;
}

export function createPgPool(opts: PgOptions): Pool {
  return new PgPool({ connectionString: opts.connectionString, max: opts.max ?? 10 });
}

/**
 * A fixed key for the migration advisory lock. `CREATE TABLE IF NOT EXISTS` and friends are not
 * safe under concurrent DDL (two runners race the Postgres catalog), so a session-level advisory
 * lock serializes concurrent `runMigrations` — across app instances in production and across
 * parallel test files locally.
 */
const MIGRATION_LOCK_KEY = 727727;

/**
 * Apply pending forward-only migrations in order, each in its own transaction, tracked in
 * `schema_migrations`. Idempotent: already-applied migrations are skipped. Concurrency-safe: holds
 * a Postgres advisory lock for the whole run so two runners cannot race the catalog.
 */
export async function runMigrations(
  pool: Pool,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<string[]> {
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

    await lock.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const applied = new Set(
      (await lock.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id),
    );

    const ran: string[] = [];
    for (const migration of migrations) {
      if (applied.has(migration.id)) continue;
      await lock.query('BEGIN');
      try {
        await lock.query(migration.sql);
        await lock.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
        await lock.query('COMMIT');
        ran.push(migration.id);
      } catch (err) {
        await lock.query('ROLLBACK');
        throw err;
      }
    }
    return ran;
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    lock.release();
  }
}

/**
 * Run `fn` in a transaction with the tenant context set via `SET LOCAL` (S2-3). `SET LOCAL ROLE`
 * drops the owner's RLS bypass so policies apply, and both settings reset at transaction end — so
 * a pooled connection can never leak one tenant's context into the next borrower.
 */
export async function withTenant<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE ghsp_app');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
