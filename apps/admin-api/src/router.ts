import { json, type HttpRequest, type HttpResponse } from './http.js';
import type { AdminDeps } from './deps.js';
import { handleSlackInstallStart, handleSlackOAuthCallback } from './handlers/slack-install.js';
import {
  handleGitHubSetupCallback,
  handleGitHubUserConnect,
  handleGitHubUserCallback,
} from './handlers/github-link.js';
import { handleExport, handleErase } from './handlers/admin.js';
import { handleSlackUninstall, handleGitHubUninstall } from './handlers/uninstall.js';

/** Pure dispatch over a parsed request, so handlers are tested without a socket. */
export async function handleRequest(req: HttpRequest, deps: AdminDeps): Promise<HttpResponse> {
  const route = `${req.method} ${req.path}`;
  switch (route) {
    case 'GET /healthz':
      return json(200, { ok: true });

    // Install flow (ADR 0005)
    case 'GET /slack/install':
      return handleSlackInstallStart(req, deps);
    case 'GET /slack/oauth/callback':
      return handleSlackOAuthCallback(req, deps);
    case 'GET /github/setup/callback':
      return handleGitHubSetupCallback(req, deps);
    case 'GET /github/connect':
      return handleGitHubUserConnect(req, deps);
    case 'GET /github/connect/callback':
      return handleGitHubUserCallback(req, deps);

    // GDPR/CCPA admin (D-4)
    case 'GET /admin/export':
      return handleExport(req, deps);
    case 'POST /admin/erase':
      return handleErase(req, deps);

    // Uninstall teardown (S2-7)
    case 'POST /internal/uninstall/slack':
      return handleSlackUninstall(req, deps);
    case 'POST /internal/uninstall/github':
      return handleGitHubUninstall(req, deps);

    default:
      return json(404, { error: 'not_found' });
  }
}
