import type { Db } from './repos.js';

/**
 * Append-only audit log (ARCHITECTURE §6). Every Slack-initiated action — allowed or refused —
 * writes one row. Tenant-scoped; call through `withTenant`. Tamper-evidence (hash chain) is a
 * phase-7 concern (REVIEW S3-4).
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
  actor: string | null;
  action: string;
  target: string | null;
  outcome: string | null;
  request_id: string | null;
}

export async function appendAudit(db: Db, entry: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (tenant_id, actor, action, target, outcome, request_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      entry.tenantId,
      entry.actor,
      entry.action,
      entry.target,
      entry.outcome,
      entry.requestId ?? null,
    ],
  );
}

/** Read the audit trail (newest first) — used by tests and, later, admin export. */
export async function listAudit(db: Db, tenantId: string): Promise<AuditRow[]> {
  const res = await db.query<AuditRow>(
    `SELECT actor, action, target, outcome, request_id
     FROM audit_log WHERE tenant_id = $1 ORDER BY id DESC`,
    [tenantId],
  );
  return res.rows;
}
