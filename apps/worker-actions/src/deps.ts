import type { Logger } from '@ghsp/observability';
import type { PolicyRow, AuditOutcome } from '@ghsp/store';
import type { SlackClient } from '@ghsp/slack-client';
import type { GithubUserActions } from '@ghsp/github-client';

export interface AuditInput {
  actor: string;
  action: string;
  target: string;
  outcome: AuditOutcome;
  requestId?: string | undefined;
}

/**
 * Everything the action pipeline depends on, injected so unit tests use in-memory fakes. The
 * Postgres `withTenant`/RLS wiring, user-token decryption and per-tenant Slack clients live behind
 * these in `main.ts`.
 */
export interface ActionDeps {
  resolveTenant(teamId: string): Promise<string | undefined>;
  /** The linked user's decrypted GitHub OAuth token, or `undefined` if the user is not linked. */
  userTokenFor(tenantId: string, slackUserId: string): Promise<string | undefined>;
  getPolicy(tenantId: string): Promise<PolicyRow | undefined>;
  appendAudit(tenantId: string, entry: AuditInput): Promise<void>;
  /** Wrap the user's token in a GitHub action client. */
  githubActionsFor(token: string): GithubUserActions;
  slackFor(tenantId: string): Promise<SlackClient>;
  /** Ephemeral reply to an interaction's `response_url` (needs no bot token). */
  postResponse(responseUrl: string, text: string): Promise<void>;
  logger: Logger;
}
