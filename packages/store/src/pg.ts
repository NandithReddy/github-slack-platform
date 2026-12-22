import { Pool, type PoolClient } from 'pg';
import { MIGRATIONS, type Migration } from './migrations.js';

export interface PgOptions {
  connectionString: string;
  max?: number;
}

export function createPgPool(opts: PgOptions): Pool {
  return new Pool({ connectionString: opts.connectionString, max: opts.max ?? 10 });
}

/**
 * Apply pending forward-only migrations in order, each in its own transaction, tracked in
 * `schema_migrations`. Idempotent: already-applied migrations are skipped.
 */
export async function runMigrations(
  pool: Pool,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<string[]> {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  const applied = new Set(
    (await pool.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id),
  );

  const ran: string[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      await client.query('COMMIT');
      ran.push(migration.id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  return ran;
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
