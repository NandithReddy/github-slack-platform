import { describe, it, expect } from 'vitest';
import { createMetrics, createHealth } from '@ghsp/observability';
import { handleRequest } from '../src/router.js';
import { makeHarness } from './helpers.js';

function get(path: string) {
  return { method: 'GET', path, query: '', headers: {}, rawBody: Buffer.alloc(0) };
}

describe('gateway operate endpoints', () => {
  it('healthz is liveness', async () => {
    const res = await handleRequest(get('/healthz'), makeHarness().deps);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body ?? '{}')).toEqual({ ok: true });
  });

  it('readyz reflects dependency checks', async () => {
    const deps = {
      ...makeHarness().deps,
      health: createHealth({ sqs: () => Promise.resolve(true) }),
    };
    const ok = await handleRequest(get('/readyz'), deps);
    expect(ok.status).toBe(200);

    const down = {
      ...makeHarness().deps,
      health: createHealth({ sqs: () => Promise.resolve(false) }),
    };
    const bad = await handleRequest(get('/readyz'), down);
    expect(bad.status).toBe(503);
  });

  it('metrics exposes recorded request counters', async () => {
    const metrics = createMetrics();
    const deps = { ...makeHarness().deps, metrics };
    // One request to generate a counter sample, then scrape.
    await handleRequest(get('/healthz'), deps);
    const res = await handleRequest(get('/metrics'), deps);
    expect(res.status).toBe(200);
    expect(res.headers?.['content-type']).toContain('text/plain');
    expect(res.body).toContain('ghsp_gateway_requests_total');
    expect(res.body).toContain('route="/healthz"');
  });

  it('works without metrics/health wired (optional deps)', async () => {
    const res = await handleRequest(get('/readyz'), makeHarness().deps);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body ?? '{}')).toEqual({ ok: true, checks: {} });
  });
});
