import type { Pool } from 'pg';
import type { Db } from './repos.js';

/**
 * Deploy-approval gate (phase 5, Flow D; ADR 0010). A `deployment_protection_rule` webhook creates
 * a pending `deploy_approval`; a Slack approver decides it; an un-decided one expires on our own
 * timer (D-11 = hold + notice, never auto-reject). Tenant-scoped — call through `withTenant`, except
 * the cross-tenant expiry scan, which runs as the owner (a system sweep, like migrations).
 */

export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'expired';

export interface DeployApprovalRow {
  id: string;
  tenant_id: string;
  repo: string;
  run_id: number;
  environment: string;
  callback_url: string;
  requester_login: string | null;
  channel_id: string | null;
  message_ts: string | null;
  state: ApprovalState;
  decided_by: string | null;
  decided_at: Date | null;
  expires_at: Date;
}

const COLUMNS = `id, tenant_id, repo, run_id, environment, callback_url, requester_login,
  channel_id, message_ts, state, decided_by, decided_at, expires_at`;

export async function createApproval(
  db: Db,
  input: {
    tenantId: string;
    repo: string;
    runId: number;
    environment: string;
    callbackUrl: string;
    requesterLogin?: string | undefined;
    expiresAt: Date;
  },
): Promise<DeployApprovalRow> {
  const res = await db.query<DeployApprovalRow>(
    `INSERT INTO deploy_approval
       (tenant_id, repo, run_id, environment, callback_url, requester_login, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLUMNS}`,
    [
      input.tenantId,
      input.repo,
      input.runId,
      input.environment,
      input.callbackUrl,
      input.requesterLogin ?? null,
      input.expiresAt,
    ],
  );
  return res.rows[0] as DeployApprovalRow;
}

export async function getApproval(db: Db, id: string): Promise<DeployApprovalRow | undefined> {
  const res = await db.query<DeployApprovalRow>(
    `SELECT ${COLUMNS} FROM deploy_approval WHERE id = $1`,
    [id],
  );
  return res.rows[0];
}

/** Record where the request message was posted, so a decision can edit it later. */
export async function setApprovalMessage(
  db: Db,
  id: string,
  channelId: string,
  messageTs: string,
): Promise<void> {
  await db.query(`UPDATE deploy_approval SET channel_id = $2, message_ts = $3 WHERE id = $1`, [
    id,
    channelId,
    messageTs,
  ]);
}

/**
 * Move a pending approval to a terminal decision. Returns the updated row, or `undefined` if it was
 * not pending (already decided/expired) — the guard that makes a double-click idempotent.
 */
export async function decideApproval(
  db: Db,
  id: string,
  state: 'approved' | 'rejected' | 'expired',
  decidedBy: string | null,
  now: Date,
): Promise<DeployApprovalRow | undefined> {
  const res = await db.query<DeployApprovalRow>(
    `UPDATE deploy_approval
       SET state = $2, decided_by = $3, decided_at = $4
     WHERE id = $1 AND state = 'pending'
     RETURNING ${COLUMNS}`,
    [id, state, decidedBy, now],
  );
  return res.rows[0];
}

/**
 * Return a claimed approval to `pending` (clearing the decider) — used to roll back when the GitHub
 * review call fails after we claimed the decision, so the gate can be retried or expired.
 */
export async function reopenApproval(db: Db, id: string): Promise<void> {
  await db.query(
    `UPDATE deploy_approval SET state = 'pending', decided_by = NULL, decided_at = NULL WHERE id = $1`,
    [id],
  );
}

/**
 * Pending approvals past their expiry, across all tenants. A **system** query run as the owner (not
 * tenant-scoped) — like migrations — so the sweep can find work without a tenant context. Pass the
 * `Pool` (not a `withTenant` client).
 */
export async function listExpiredApprovals(pool: Pool, now: Date): Promise<DeployApprovalRow[]> {
  const res = await pool.query<DeployApprovalRow>(
    `SELECT ${COLUMNS} FROM deploy_approval WHERE state = 'pending' AND expires_at <= $1`,
    [now],
  );
  return res.rows;
}
