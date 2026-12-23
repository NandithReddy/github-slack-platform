import type { Logger } from '@ghsp/observability';
import type { ThreadMapStore } from '@ghsp/store';
import type { SlackClient } from '@ghsp/slack-client';
import type { BackpressureGate, Coalescer } from '@ghsp/resilience';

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
  /**
   * Backpressure gate (phase 6): admission control before each channel post — circuit breaker +
   * per-channel + per-tenant token buckets. When absent (unit tests), posting is unthrottled.
   */
  gate?: BackpressureGate | undefined;
  /**
   * Event coalescer (phase 6): collapses a burst of updates for one resource to a single render.
   * When absent, every matched event renders.
   */
  coalescer?: Coalescer | undefined;
}
