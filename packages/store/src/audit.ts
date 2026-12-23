import { createHash } from 'node:crypto';
import type { Db } from './repos.js';

/**
 * Append-only, tamper-evident audit log (ARCHITECTURE §6; REVIEW S3-4). Every Slack-initiated
 * action — allowed or refused — writes one row. Rows are chained per tenant with a SHA-256 hash:
 * each row stores the previous row's hash (`prev_hash`) and its own (`row_hash`), so any insert,
 * edit, delete or reorder breaks the chain and `verifyAuditChain` detects it. Tenant-scoped; call
 * through `withTenant`.
 */
export type AuditOutcome = 'allowed' | 'refused' | 'error';

export interface AuditEntry {
  tenantId: string;
  actor: string;
  action: string;
  target: string;
  outcome: AuditOutcome;
  requestId?: string | undefined;
}

export interface AuditRow {
  id: string;
  actor: string | null;
  action: string;
  target: string | null;
  outcome: string | null;
  request_id: string | null;
  at: string;
  prev_hash: string | null;
  row_hash: string | null;
}

/** The genesis predecessor for the first row of a tenant's chain. */
export const AUDIT_GENESIS = '';

/** Immutable fields that a row's hash commits to. */
export interface AuditHashFields {
  tenantId: string;
  actor: string | null;
  action: string;
  target: string | null;
  outcome: string | null;
  requestId: string | null;
  at: string;
}

/**
 * Pure, deterministic row hash: SHA-256 over the predecessor hash plus a canonical JSON encoding of
 * the row's immutable fields. A JSON array avoids delimiter ambiguity between field values. Same
 * inputs ⇒ same hash, so the verifier can recompute it from stored columns.
 */
export function computeAuditHash(prevHash: string, fields: AuditHashFields): string {
  const payload = JSON.stringify([
    fields.tenantId,
    fields.actor,
    fields.action,
    fields.target,
    fields.outcome,
    fields.requestId,
    fields.at,
  ]);
  return createHash('sha256').update(prevHash).update('\n').update(payload).digest('hex');
}

export async function appendAudit(db: Db, entry: AuditEntry): Promise<void> {
  // Serialize appends for this tenant within the transaction so concurrent actions cannot race the
  // chain (the lock releases at commit/rollback). Then read the current tail under that lock.
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`audit:${entry.tenantId}`]);
  const tail = await db.query<{ row_hash: string | null }>(
    'SELECT row_hash FROM audit_log WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1',
    [entry.tenantId],
  );
  const prevHash = tail.rows[0]?.row_hash ?? AUDIT_GENESIS;

  const at = new Date().toISOString();
  const rowHash = computeAuditHash(prevHash, {
    tenantId: entry.tenantId,
    actor: entry.actor,
    action: entry.action,
    target: entry.target,
    outcome: entry.outcome,
    requestId: entry.requestId ?? null,
    at,
  });

  await db.query(
    `INSERT INTO audit_log (tenant_id, actor, action, target, outcome, request_id, at, prev_hash, row_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      entry.tenantId,
      entry.actor,
      entry.action,
      entry.target,
      entry.outcome,
      entry.requestId ?? null,
      at,
      prevHash,
      rowHash,
    ],
  );
}

/** Read the audit trail (newest first) — used by tests and the admin export. */
export async function listAudit(db: Db, tenantId: string): Promise<AuditRow[]> {
  const res = await db.query<AuditRow>(
    `SELECT id::text AS id, actor, action, target, outcome, request_id,
            to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
            prev_hash, row_hash
     FROM audit_log WHERE tenant_id = $1 ORDER BY id DESC`,
    [tenantId],
  );
  return res.rows;
}

export interface ChainVerification {
  ok: boolean;
  /** The id of the first row whose hash or link does not check out, if any. */
  brokenAtId?: string;
  /** Number of rows examined. */
  count: number;
}

/**
 * Walk a tenant's chain oldest→newest and recompute each row's hash from its stored fields. The
 * chain is intact when every row's `prev_hash` equals the previous row's `row_hash` and every
 * `row_hash` recomputes. Detects edits (hash mismatch), deletes/reorders (link mismatch) and
 * appended forgeries (recompute fails without the real predecessor).
 */
export async function verifyAuditChain(db: Db, tenantId: string): Promise<ChainVerification> {
  const res = await db.query<AuditRow>(
    `SELECT id::text AS id, actor, action, target, outcome, request_id,
            to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
            prev_hash, row_hash
     FROM audit_log WHERE tenant_id = $1 ORDER BY id ASC`,
    [tenantId],
  );

  let expectedPrev = AUDIT_GENESIS;
  for (const row of res.rows) {
    const recomputed = computeAuditHash(row.prev_hash ?? AUDIT_GENESIS, {
      tenantId,
      actor: row.actor,
      action: row.action,
      target: row.target,
      outcome: row.outcome,
      requestId: row.request_id,
      at: row.at,
    });
    if (row.prev_hash !== expectedPrev || row.row_hash !== recomputed) {
      return { ok: false, brokenAtId: row.id, count: res.rows.length };
    }
    expectedPrev = row.row_hash ?? AUDIT_GENESIS;
  }
  return { ok: true, count: res.rows.length };
}
