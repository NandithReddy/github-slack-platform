import { describe, it, expect } from 'vitest';
import { opsResponse } from '../src/ops-server.js';
import { createMetrics } from '../src/metrics.js';
import { createHealth } from '../src/health.js';

const metrics = () => {
  const m = createMetrics();
  m.counter('ghsp_up', 'up').inc();
  return m;
};

describe('opsResponse', () => {
  it('serves liveness at /healthz', async () => {
    const r = await opsResponse('/healthz', metrics(), createHealth({}));
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true });
  });

  it('serves readiness 200 when checks pass', async () => {
    const r = await opsResponse(
      '/readyz',
      metrics(),
      createHealth({ db: () => Promise.resolve(true) }),
    );
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ ok: true, checks: { db: true } });
  });

  it('serves readiness 503 when a check fails', async () => {
    const r = await opsResponse(
      '/readyz',
      metrics(),
      createHealth({ db: () => Promise.resolve(false) }),
    );
    expect(r.status).toBe(503);
  });

  it('serves metrics as prometheus text', async () => {
    const r = await opsResponse('/metrics', metrics(), createHealth({}));
    expect(r.status).toBe(200);
    expect(r.contentType).toContain('text/plain');
    expect(r.body).toContain('ghsp_up 1');
  });

  it('404s an unknown path', async () => {
    const r = await opsResponse('/nope', metrics(), createHealth({}));
    expect(r.status).toBe(404);
  });
});
