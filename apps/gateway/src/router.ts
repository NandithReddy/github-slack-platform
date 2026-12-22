import { json, type HttpRequest, type HttpResponse } from './http.js';
import type { GatewayDeps } from './deps.js';
import { handleGitHubWebhook } from './handlers/github-webhook.js';
import { handleSlackEvents } from './handlers/slack-events.js';
import { handleSlackCommands } from './handlers/slack-commands.js';
import { handleSlackInteractions } from './handlers/slack-interactions.js';

/** Pure dispatch over a parsed request, so handlers are tested without a socket. */
export async function handleRequest(req: HttpRequest, deps: GatewayDeps): Promise<HttpResponse> {
  if (req.method === 'GET' && req.path === '/healthz') return json(200, { ok: true });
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
