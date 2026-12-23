import { createServer, type Server } from 'node:http';
import type { Metrics } from './metrics.js';
import type { Health } from './health.js';
import type { Logger } from './logger.js';

/**
 * A tiny operate HTTP surface (phase 7) for services that otherwise have no HTTP server — the
 * queue-draining workers. Serves `GET /healthz` (liveness), `GET /readyz` (readiness → 503 when a
 * dependency check fails) and `GET /metrics` (Prometheus text). The dispatch is a pure function so
 * it is unit-tested without binding a socket.
 */
export interface OpsResponse {
  status: number;
  contentType: string;
  body: string;
}

export async function opsResponse(
  path: string,
  metrics: Metrics,
  health: Health,
): Promise<OpsResponse> {
  if (path === '/healthz') {
    return {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(health.liveness()),
    };
  }
  if (path === '/readyz') {
    const r = await health.readiness();
    return {
      status: r.ok ? 200 : 503,
      contentType: 'application/json',
      body: JSON.stringify(r),
    };
  }
  if (path === '/metrics') {
    return { status: 200, contentType: 'text/plain; version=0.0.4', body: metrics.renderProm() };
  }
  return {
    status: 404,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'not_found' }),
  };
}

export function createOpsServer(opts: {
  metrics: Metrics;
  health: Health;
  logger: Logger;
}): Server {
  return createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    void opsResponse(path, opts.metrics, opts.health)
      .then((r) => {
        res.writeHead(r.status, { 'content-type': r.contentType });
        res.end(r.body);
      })
      .catch((err: unknown) => {
        opts.logger.error({ err }, 'ops server error');
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_error' }));
      });
  });
}
