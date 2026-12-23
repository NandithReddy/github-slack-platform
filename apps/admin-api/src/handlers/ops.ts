import { timingSafeEqual } from 'node:crypto';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { AdminDeps } from '../deps.js';
import type { AuditRow } from '@ghsp/store';

/** Constant-time bearer check, shared with the GDPR/CCPA endpoints (D-4). */
export function authorized(req: HttpRequest, adminToken: string): boolean {
  const header = req.headers['authorization'] ?? '';
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const presented = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(adminToken);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function requireTenant(req: HttpRequest): string | undefined {
  return new URLSearchParams(req.query).get('tenant_id') ?? undefined;
}

function csvEscape(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function auditCsv(rows: AuditRow[]): string {
  const header = 'id,at,actor,action,target,outcome,request_id,prev_hash,row_hash';
  const lines = rows.map((r) =>
    [
      r.id,
      r.at,
      r.actor ?? '',
      r.action,
      r.target ?? '',
      r.outcome ?? '',
      r.request_id ?? '',
      r.prev_hash ?? '',
      r.row_hash ?? '',
    ]
      .map((v) => csvEscape(String(v)))
      .join(','),
  );
  return [header, ...lines].join('\n') + '\n';
}

/**
 * GET /admin/audit?tenant_id=&format=json|csv — the tamper-evident audit trail, with the chain
 * verification result attached so a reader can trust the export (phase 7).
 */
export async function handleAuditExport(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const tenantId = requireTenant(req);
  if (!tenantId) return json(400, { error: 'missing_tenant_id' });

  const [rows, verification] = await Promise.all([
    deps.store.listAudit(tenantId),
    deps.store.verifyAuditChain(tenantId),
  ]);
  deps.logger.info({ tenant_id: tenantId, rows: rows.length }, 'audit export');

  const format = new URLSearchParams(req.query).get('format');
  if (format === 'csv') {
    return {
      status: 200,
      headers: {
        'content-type': 'text/csv',
        'content-disposition': `attachment; filename="audit-${tenantId}.csv"`,
        'x-audit-chain-ok': String(verification.ok),
      },
      body: auditCsv(rows),
    };
  }
  return json(200, { verification, rows });
}

/** GET /admin/audit/verify?tenant_id= — just the chain verdict. */
export async function handleAuditVerify(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const tenantId = requireTenant(req);
  if (!tenantId) return json(400, { error: 'missing_tenant_id' });
  const verification = await deps.store.verifyAuditChain(tenantId);
  return json(verification.ok ? 200 : 409, verification);
}

/** GET /admin/approvers?tenant_id= */
export async function handleListApprovers(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const tenantId = requireTenant(req);
  if (!tenantId) return json(400, { error: 'missing_tenant_id' });
  return json(200, { approvers: await deps.store.listApprovers(tenantId) });
}

/** POST /admin/approvers  body: { tenant_id, slack_user_id, environment? } */
export async function handleAddApprover(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  let body: { tenant_id?: string; slack_user_id?: string; environment?: string };
  try {
    body = JSON.parse(req.rawBody.toString('utf8') || '{}') as typeof body;
  } catch {
    return json(400, { error: 'invalid_json' });
  }
  if (!body.tenant_id || !body.slack_user_id) {
    return json(400, { error: 'missing_fields', need: ['tenant_id', 'slack_user_id'] });
  }
  await deps.store.addApprover({
    tenantId: body.tenant_id,
    slackUserId: body.slack_user_id,
    environment: body.environment ?? '',
  });
  deps.logger.info(
    {
      tenant_id: body.tenant_id,
      slack_user_id: body.slack_user_id,
      environment: body.environment ?? '',
    },
    'approver added',
  );
  return json(200, { ok: true });
}

/** DELETE /admin/approvers?tenant_id=&slack_user_id=&environment= */
export async function handleRemoveApprover(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const params = new URLSearchParams(req.query);
  const tenantId = params.get('tenant_id');
  const slackUserId = params.get('slack_user_id');
  if (!tenantId || !slackUserId) {
    return json(400, { error: 'missing_fields', need: ['tenant_id', 'slack_user_id'] });
  }
  const removed = await deps.store.removeApprover({
    tenantId,
    slackUserId,
    environment: params.get('environment') ?? '',
  });
  return json(removed ? 200 : 404, { ok: removed });
}

/** GET /admin/policy?tenant_id= */
export async function handleGetPolicy(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const tenantId = requireTenant(req);
  if (!tenantId) return json(400, { error: 'missing_tenant_id' });
  const policy = await deps.store.getPolicy(tenantId);
  return json(200, { policy: policy ?? null });
}

/** PUT /admin/policy  body: { tenant_id, allowed_repos?, allowed_actions? } */
export async function handlePutPolicy(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  let body: { tenant_id?: string; allowed_repos?: unknown; allowed_actions?: unknown };
  try {
    body = JSON.parse(req.rawBody.toString('utf8') || '{}') as typeof body;
  } catch {
    return json(400, { error: 'invalid_json' });
  }
  if (!body.tenant_id) return json(400, { error: 'missing_tenant_id' });
  const asStrings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const policy = await deps.store.upsertPolicy({
    tenantId: body.tenant_id,
    allowedRepos: asStrings(body.allowed_repos),
    allowedActions: asStrings(body.allowed_actions),
  });
  deps.logger.info({ tenant_id: body.tenant_id }, 'policy updated');
  return json(200, { policy });
}

/** GET /admin/subscriptions?tenant_id=&channel= */
export async function handleListSubscriptions(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const params = new URLSearchParams(req.query);
  const tenantId = params.get('tenant_id');
  if (!tenantId) return json(400, { error: 'missing_tenant_id' });
  const channel = params.get('channel') ?? undefined;
  return json(200, { subscriptions: await deps.store.listSubscriptions(tenantId, channel) });
}

/** GET /metrics — Prometheus text exposition (no auth; carries no secrets). */
export function handleMetrics(_req: HttpRequest, deps: AdminDeps): HttpResponse {
  return {
    status: 200,
    headers: { 'content-type': 'text/plain; version=0.0.4' },
    body: deps.metrics.renderProm(),
  };
}

/** GET /readyz — readiness; 503 when any dependency check fails. */
export async function handleReadyz(_req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  const r = await deps.health.readiness();
  return json(r.ok ? 200 : 503, r);
}
