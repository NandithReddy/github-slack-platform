import type { Db } from './repos.js';

/**
 * Per-tenant action policy (ARCHITECTURE §5/§6). The policy engine checks every Slack-initiated
 * action before GitHub is called. Tenant-scoped — call through `withTenant`.
 *
 * Semantics: an **empty** list means "no restriction". So a tenant with no policy row, or empty
 * lists, allows any action (GitHub still enforces its own permissions); a non-empty list enforces
 * membership. Phase 5 adds approver groups for deploy separation-of-duties.
 */
export interface PolicyRow {
  tenant_id: string;
  allowed_repos: string[];
  allowed_actions: string[];
}

export async function getPolicy(db: Db, tenantId: string): Promise<PolicyRow | undefined> {
  const res = await db.query<PolicyRow>(
    `SELECT tenant_id, allowed_repos, allowed_actions FROM policy WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows[0];
}

export async function upsertPolicy(
  db: Db,
  input: { tenantId: string; allowedRepos?: string[]; allowedActions?: string[] },
): Promise<PolicyRow> {
  const res = await db.query<PolicyRow>(
    `INSERT INTO policy (tenant_id, allowed_repos, allowed_actions)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE SET
       allowed_repos = EXCLUDED.allowed_repos,
       allowed_actions = EXCLUDED.allowed_actions,
       updated_at = now()
     RETURNING tenant_id, allowed_repos, allowed_actions`,
    [input.tenantId, input.allowedRepos ?? [], input.allowedActions ?? []],
  );
  return res.rows[0] as PolicyRow;
}

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
}

/** Pure policy evaluation — no DB, so it is trivially testable. */
export function evaluatePolicy(
  policy: PolicyRow | undefined,
  req: { repo: string; action: string },
): PolicyDecision {
  if (!policy) return { allowed: true };

  if (policy.allowed_repos.length > 0 && !policy.allowed_repos.includes(req.repo)) {
    return { allowed: false, reason: `repo ${req.repo} is not allowed by policy` };
  }
  if (policy.allowed_actions.length > 0 && !policy.allowed_actions.includes(req.action)) {
    return { allowed: false, reason: `action ${req.action} is not allowed by policy` };
  }
  return { allowed: true };
}
