import type { Vault } from '@ghsp/store';
import type { Logger, Metrics, Health } from '@ghsp/observability';
import type { AdminStore } from './store.js';
import type { SlackOAuthClient, GitHubUserClient, GitHubAppClient } from './oauth-clients.js';

export interface AdminConfig {
  /** HMAC secret for signed install `state` (ADR 0005). */
  stateSecret: string;
  /** Public origin of this service, used to build our own OAuth callback `redirect_uri`s. */
  publicBaseUrl: string;
  slackClientId: string;
  slackInstallScopes: string[];
  githubAppSlug: string;
  githubClientId: string;
  /** Bearer token guarding the GDPR/CCPA admin endpoints (D-4). */
  adminToken: string;
}

/** Everything the admin-api handlers depend on, injected so tests use in-memory fakes. */
export interface AdminDeps {
  store: AdminStore;
  vault: Vault;
  slackOAuth: SlackOAuthClient;
  githubOAuth: GitHubUserClient;
  githubApp: GitHubAppClient;
  config: AdminConfig;
  logger: Logger;
  /** Metrics registry rendered at `GET /metrics` (phase 7). */
  metrics: Metrics;
  /** Liveness/readiness probes for `GET /healthz` and `GET /readyz` (phase 7). */
  health: Health;
  /** Injectable clock for deterministic state signing/verification tests. */
  now?: (() => number) | undefined;
}
