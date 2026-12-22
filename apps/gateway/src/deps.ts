import type { IdempotencyStore, RawPayloadStore } from '@ghsp/store';
import type { QueueProducer } from '@ghsp/queue';
import type { Logger } from '@ghsp/observability';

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
  /** Injectable clock for deterministic timestamp tests. */
  now?: (() => number) | undefined;
}
