import type { IdempotencyStore, RawPayloadStore } from '@ghsp/store';
import type { QueueProducer } from '@ghsp/queue';
import type { Logger, Metrics, Health } from '@ghsp/observability';

export interface GatewaySecrets {
  slackSigningSecret: string;
  githubWebhookSecret: string;
}

/** Everything the gateway handlers depend on, injected so tests can use in-memory fakes. */
export interface GatewayDeps {
  idempotency: IdempotencyStore;
  rawPayload: RawPayloadStore;
  queue: QueueProducer;
  secrets: GatewaySecrets;
  logger: Logger;
  /** Metrics registry for `/metrics` and request SLIs (phase 7). Optional for tests. */
  metrics?: Metrics | undefined;
  /** Readiness probes for `/readyz` (phase 7). Optional for tests. */
  health?: Health | undefined;
  /** Injectable clock for deterministic timestamp tests. */
  now?: (() => number) | undefined;
  /**
   * Resolve a Slack workspace's bot token (S1-1 modal fast path). Optional: when either this or
   * `openModal` is absent, the gateway falls back to enqueuing the interaction instead of opening a
   * modal synchronously.
   */
  resolveBotToken?: ((teamId: string) => Promise<string | undefined>) | undefined;
  /** Open a Slack modal via `views.open` using the given bot token (S1-1 modal fast path). */
  openModal?:
    | ((token: string, triggerId: string, view: Record<string, unknown>) => Promise<void>)
    | undefined;
}
