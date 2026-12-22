import { timingSafeEqual } from 'node:crypto';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { AdminDeps } from '../deps.js';

/** Constant-time bearer check for the privileged GDPR/CCPA endpoints (D-4). */
function authorized(req: HttpRequest, adminToken: string): boolean {
  const header = req.headers['authorization'] ?? '';
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const presented = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(adminToken);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * GDPR/CCPA data export (D-4). Returns stored records as metadata; token ciphertext is never
 * included (the store returns `has_*_token` booleans). GET /admin/export?tenant_id=.
 */
export async function handleExport(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const tenantId = new URLSearchParams(req.query).get('tenant_id');
  if (!tenantId) return json(400, { error: 'missing_tenant_id' });

  const data = await deps.store.exportTenant(tenantId);
  if (!data.tenant) return json(404, { error: 'not_found' });
  deps.logger.info({ tenant_id: tenantId }, 'tenant data export');
  return json(200, data);
}

/**
 * GDPR/CCPA erasure (D-4). Full tenant purge; children cascade. POST /admin/erase?tenant_id=.
 */
export async function handleErase(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  if (!authorized(req, deps.config.adminToken)) return json(401, { error: 'unauthorized' });
  const tenantId = new URLSearchParams(req.query).get('tenant_id');
  if (!tenantId) return json(400, { error: 'missing_tenant_id' });

  await deps.store.purgeTenant(tenantId);
  deps.logger.info({ tenant_id: tenantId }, 'tenant data erased');
  return json(200, { ok: true });
}
