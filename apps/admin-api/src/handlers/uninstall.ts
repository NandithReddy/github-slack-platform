import { timingSafeEqual } from 'node:crypto';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { AdminDeps } from '../deps.js';

/** Internal service auth (reuses the admin bearer) for uninstall callbacks. */
function authorized(req: HttpRequest, adminToken: string): boolean {
  const header = req.headers['authorization'] ?? '';
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const presented = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(adminToken);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Tenant teardown on uninstall (S2-7). Slack `app_uninstalled` / `tokens_revoked` and GitHub
 * `installation.deleted` reach the worker from the gateway; the worker calls these to purge all
 * tenant data (same code path as GDPR erasure). Idempotent: unknown tenant is a no-op 200.
 */
export async function handleSlackUninstall(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const teamId = new URLSearchParams(req.query).get('team_id');
  if (!teamId) return json(400, { error: 'missing_team_id' });

  const tenant = await deps.store.findTenantBySlackTeam(teamId);
  if (!tenant) return json(200, { ok: true, purged: false });
  await deps.store.purgeTenant(tenant.tenant_id);
  deps.logger.info({ tenant_id: tenant.tenant_id }, 'tenant purged on slack uninstall');
  return json(200, { ok: true, purged: true });
}

export async function handleGitHubUninstall(
  req: HttpRequest,
  deps: AdminDeps,
): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const installationIdRaw = new URLSearchParams(req.query).get('installation_id');
  if (!installationIdRaw) return json(400, { error: 'missing_installation_id' });
  const installationId = Number(installationIdRaw);
  if (!Number.isInteger(installationId) || installationId <= 0) {
    return json(400, { error: 'invalid_installation_id' });
  }

  const tenantId = await deps.store.tenantForInstallation(installationId);
  if (!tenantId) return json(200, { ok: true, purged: false });
  await deps.store.purgeTenant(tenantId);
  deps.logger.info({ tenant_id: tenantId }, 'tenant purged on github uninstall');
  return json(200, { ok: true, purged: true });
}
