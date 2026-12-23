import type { Db } from './repos.js';

/**
 * Per-tenant deploy approver list and the separation-of-duties check (phase 5, ADR 0010). An
 * `environment` of `''` grants approval for **all** environments; a specific name scopes it. The
 * gate is **fail-closed**: if no approver is configured for an environment, nobody can approve —
 * safer than permissive for a deployment gate. Approval runs as the approver's own GitHub token, so
 * GitHub's environment reviewer rules still apply underneath.
 */

export interface ApproverRow {
  environment: string;
  slack_user_id: string;
}

export async function addApprover(
  db: Db,
  input: { tenantId: string; environment?: string | undefined; slackUserId: string },
): Promise<void> {
  await db.query(
    `INSERT INTO approver (tenant_id, environment, slack_user_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, environment, slack_user_id) DO NOTHING`,
    [input.tenantId, input.environment ?? '', input.slackUserId],
  );
}

export async function removeApprover(
  db: Db,
  input: { tenantId: string; environment?: string | undefined; slackUserId: string },
): Promise<boolean> {
  const res = await db.query(
    `DELETE FROM approver WHERE tenant_id = $1 AND environment = $2 AND slack_user_id = $3`,
    [input.tenantId, input.environment ?? '', input.slackUserId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function listApprovers(db: Db, tenantId: string): Promise<ApproverRow[]> {
  const res = await db.query<ApproverRow>(
    `SELECT environment, slack_user_id FROM approver WHERE tenant_id = $1
     ORDER BY environment, slack_user_id`,
    [tenantId],
  );
  return res.rows;
}

export interface ApprovalDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * May this Slack user approve a deployment to `environment`? Pure, so trivially testable.
 * Fail-closed: empty approver set ⇒ denied. Separation of duties: an approver whose linked GitHub
 * login equals the requester's is denied.
 */
export function canApprove(input: {
  approvers: ApproverRow[];
  environment: string;
  actorSlackId: string;
  actorGithubLogin?: string | undefined;
  requesterLogin?: string | undefined;
}): ApprovalDecision {
  if (
    input.actorGithubLogin &&
    input.requesterLogin &&
    input.actorGithubLogin.toLowerCase() === input.requesterLogin.toLowerCase()
  ) {
    return { allowed: false, reason: 'you cannot approve your own deployment' };
  }

  const authorized = input.approvers.some(
    (a) =>
      a.slack_user_id === input.actorSlackId &&
      (a.environment === '' || a.environment === input.environment),
  );
  if (!authorized)
    return { allowed: false, reason: 'you are not an approver for this environment' };
  return { allowed: true };
}
