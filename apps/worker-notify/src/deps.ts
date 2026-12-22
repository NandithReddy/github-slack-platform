import type { Logger } from '@ghsp/observability';
import type { ThreadMapStore } from '@ghsp/store';
import type { SlackClient } from '@ghsp/slack-client';

export interface MatchedSubscription {
  channelId: string;
  filters: Record<string, unknown>;
}

/**
 * Everything the notification pipeline depends on, injected so unit tests use in-memory fakes
 * (no Postgres/DynamoDB/Slack). The Postgres `withTenant` + RLS wiring and per-tenant bot-token
 * decryption live behind `listSubscriptions` / `slackFor` in `main.ts`.
 */
export interface NotifyDeps {
  /** Enabled subscriptions for a repo + event type within one tenant (RLS-scoped). */
  listSubscriptions(
    tenantId: string,
    repo: string,
    eventType: string,
  ): Promise<MatchedSubscription[]>;
  threadMap: ThreadMapStore;
  /** A Slack client bound to the tenant's (decrypted) bot token. */
  slackFor(tenantId: string): Promise<SlackClient>;
  logger: Logger;
  now?: (() => number) | undefined;
}
