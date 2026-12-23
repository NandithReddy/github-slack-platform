import { describe, it, expect } from 'vitest';
import type { AuditRow } from '@ghsp/store';
import { handleRequest } from '../src/router.js';
import { makeDeps, req, ADMIN_TOKEN } from './helpers.js';

const bearer = (token = ADMIN_TOKEN): Record<string, string> => ({
  authorization: `Bearer ${token}`,
});

function auditRow(id: string, over: Partial<AuditRow> = {}): AuditRow {
  return {
    id,
    actor: 'U1',
    action: 'merge',
    target: 'acme/web#1',
    outcome: 'allowed',
    request_id: 'r1',
    at: '2026-12-23T00:00:00.000Z',
    prev_hash: '',
    row_hash: 'abc',
    ...over,
  };
}

describe('operate: health, readiness, metrics', () => {
  it('healthz returns liveness', async () => {
    const res = await handleRequest(req('GET', '/healthz'), makeDeps());
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body ?? '{}')).toEqual({ ok: true });
  });

  it('readyz is 200 when checks pass', async () => {
    const res = await handleRequest(req('GET', '/readyz'), makeDeps());
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body ?? '{}')).toMatchObject({ ok: true, checks: { postgres: true } });
  });

  it('readyz is 503 when a check fails', async () => {
    const deps = makeDeps();
    deps.store.ping = () => Promise.resolve(false);
    const res = await handleRequest(req('GET', '/readyz'), deps);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body ?? '{}').ok).toBe(false);
  });

  it('metrics renders Prometheus text for recorded series', async () => {
    const deps = makeDeps();
    deps.metrics.counter('ghsp_test_total', 'test').inc(2);
    const res = await handleRequest(req('GET', '/metrics'), deps);
    expect(res.status).toBe(200);
    expect(res.headers?.['content-type']).toContain('text/plain');
    expect(res.body).toContain('ghsp_test_total 2');
  });
});

describe('operate: audit export + verify (authz)', () => {
  it('rejects without a bearer token', async () => {
    const res = await handleRequest(
      req('GET', '/admin/audit', { query: 'tenant_id=t1' }),
      makeDeps(),
    );
    expect(res.status).toBe(401);
  });

  it('rejects a wrong bearer token', async () => {
    const res = await handleRequest(
      req('GET', '/admin/audit', { query: 'tenant_id=t1', headers: bearer('nope') }),
      makeDeps(),
    );
    expect(res.status).toBe(401);
  });

  it('400 without tenant_id', async () => {
    const res = await handleRequest(req('GET', '/admin/audit', { headers: bearer() }), makeDeps());
    expect(res.status).toBe(400);
  });

  it('returns rows + verification as JSON', async () => {
    const deps = makeDeps();
    deps.store.auditByTenant.set('t1', [auditRow('2'), auditRow('1')]);
    const res = await handleRequest(
      req('GET', '/admin/audit', { query: 'tenant_id=t1', headers: bearer() }),
      deps,
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body ?? '{}');
    expect(body.rows).toHaveLength(2);
    expect(body.verification).toEqual({ ok: true, count: 2 });
  });

  it('returns CSV with a chain-ok header when format=csv', async () => {
    const deps = makeDeps();
    deps.store.auditByTenant.set('t1', [auditRow('1', { target: 'a,b"c' })]);
    const res = await handleRequest(
      req('GET', '/admin/audit', { query: 'tenant_id=t1&format=csv', headers: bearer() }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(res.headers?.['content-type']).toBe('text/csv');
    expect(res.headers?.['x-audit-chain-ok']).toBe('true');
    expect(res.body).toContain('id,at,actor,action,target,outcome,request_id,prev_hash,row_hash');
    expect(res.body).toContain('"a,b""c"'); // CSV-escaped
  });

  it('verify returns 200 ok when intact, 409 when broken', async () => {
    const deps = makeDeps();
    deps.store.auditByTenant.set('t1', [auditRow('1')]);
    const ok = await handleRequest(
      req('GET', '/admin/audit/verify', { query: 'tenant_id=t1', headers: bearer() }),
      deps,
    );
    expect(ok.status).toBe(200);

    deps.store.chainOkByTenant.set('t1', false);
    const broken = await handleRequest(
      req('GET', '/admin/audit/verify', { query: 'tenant_id=t1', headers: bearer() }),
      deps,
    );
    expect(broken.status).toBe(409);
    expect(JSON.parse(broken.body ?? '{}').ok).toBe(false);
  });
});

describe('operate: approver + policy management', () => {
  it('adds, lists and removes an approver', async () => {
    const deps = makeDeps();
    const add = await handleRequest(
      req('POST', '/admin/approvers', {
        headers: bearer(),
        body: JSON.stringify({ tenant_id: 't1', slack_user_id: 'U9', environment: 'prod' }),
      }),
      deps,
    );
    expect(add.status).toBe(200);

    const list = await handleRequest(
      req('GET', '/admin/approvers', { query: 'tenant_id=t1', headers: bearer() }),
      deps,
    );
    expect(JSON.parse(list.body ?? '{}').approvers).toEqual([
      { environment: 'prod', slack_user_id: 'U9' },
    ]);

    const del = await handleRequest(
      req('DELETE', '/admin/approvers', {
        query: 'tenant_id=t1&slack_user_id=U9&environment=prod',
        headers: bearer(),
      }),
      deps,
    );
    expect(del.status).toBe(200);
    const after = await handleRequest(
      req('GET', '/admin/approvers', { query: 'tenant_id=t1', headers: bearer() }),
      deps,
    );
    expect(JSON.parse(after.body ?? '{}').approvers).toEqual([]);
  });

  it('removing a missing approver is 404', async () => {
    const res = await handleRequest(
      req('DELETE', '/admin/approvers', {
        query: 'tenant_id=t1&slack_user_id=U9',
        headers: bearer(),
      }),
      makeDeps(),
    );
    expect(res.status).toBe(404);
  });

  it('add approver requires fields', async () => {
    const res = await handleRequest(
      req('POST', '/admin/approvers', {
        headers: bearer(),
        body: JSON.stringify({ tenant_id: 't1' }),
      }),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it('puts and gets a policy', async () => {
    const deps = makeDeps();
    const put = await handleRequest(
      req('PUT', '/admin/policy', {
        headers: bearer(),
        body: JSON.stringify({
          tenant_id: 't1',
          allowed_repos: ['acme/web'],
          allowed_actions: ['approve'],
        }),
      }),
      deps,
    );
    expect(put.status).toBe(200);
    const get = await handleRequest(
      req('GET', '/admin/policy', { query: 'tenant_id=t1', headers: bearer() }),
      deps,
    );
    expect(JSON.parse(get.body ?? '{}').policy).toEqual({
      tenant_id: 't1',
      allowed_repos: ['acme/web'],
      allowed_actions: ['approve'],
    });
  });
});

describe('operate: dashboard', () => {
  it('serves read-only HTML without auth', async () => {
    const res = await handleRequest(req('GET', '/admin/dashboard'), makeDeps());
    expect(res.status).toBe(200);
    expect(res.headers?.['content-type']).toContain('text/html');
    expect(res.headers?.['x-frame-options']).toBe('DENY');
    expect(res.body).toContain('GHSP admin dashboard');
  });
});
