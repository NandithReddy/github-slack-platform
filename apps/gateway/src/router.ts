import { json, type HttpRequest, type HttpResponse } from './http.js';
import type { GatewayDeps } from './deps.js';
import { handleGitHubWebhook } from './handlers/github-webhook.js';
import { handleSlackEvents } from './handlers/slack-events.js';
import { handleSlackCommands } from './handlers/slack-commands.js';
import { handleSlackInteractions } from './handlers/slack-interactions.js';

/** Known routes, so the metric label has bounded cardinality (an unknown path → "other"). */
const KNOWN_ROUTES = new Set([
  '/healthz',
  '/readyz',
  '/metrics',
  '/github/webhook',
  '/slack/events',
  '/slack/commands',
  '/slack/interactions',
]);

/** Pure dispatch over a parsed request, so handlers are tested without a socket. */
export async function handleRequest(req: HttpRequest, deps: GatewayDeps): Promise<HttpResponse> {
  const res = await dispatch(req, deps);
  // Request-outcome SLI (phase 7): count by route + status class, if a registry is wired. The route
  // label is bucketed to known paths so an attacker spraying random paths cannot grow the series set.
  deps.metrics
    ?.counter('ghsp_gateway_requests_total', 'gateway HTTP requests by route and status class')
    .inc(1, {
      route: KNOWN_ROUTES.has(req.path) ? req.path : 'other',
      status: `${Math.floor(res.status / 100)}xx`,
    });
  return res;
}

async function dispatch(req: HttpRequest, deps: GatewayDeps): Promise<HttpResponse> {
  // Operate endpoints (phase 7): liveness/readiness/metrics.
  if (req.method === 'GET' && req.path === '/healthz') {
    return json(200, deps.health?.liveness() ?? { ok: true });
  }
  if (req.method === 'GET' && req.path === '/readyz') {
    if (!deps.health) return json(200, { ok: true, checks: {} });
    const r = await deps.health.readiness();
    return json(r.ok ? 200 : 503, r);
  }
  if (req.method === 'GET' && req.path === '/metrics') {
    return {
      status: 200,
      headers: { 'content-type': 'text/plain; version=0.0.4' },
      body: deps.metrics?.renderProm() ?? '',
    };
  }
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  switch (req.path) {
    case '/github/webhook':
      return handleGitHubWebhook(req, deps);
    case '/slack/events':
      return handleSlackEvents(req, deps);
    case '/slack/commands':
      return handleSlackCommands(req, deps);
    case '/slack/interactions':
      return handleSlackInteractions(req, deps);
    default:
      return json(404, { error: 'not_found' });
  }
}
