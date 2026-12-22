import type { QueueMessage } from './producer.js';

/**
 * Consumer interface only (ADR 0003): workers in phase 3+ implement polling/handling.
 * Defined here so the envelope/queue contract is complete, but not driven in phase 1.
 */
export interface QueueConsumer {
  poll(handler: (message: QueueMessage) => Promise<void>): Promise<void>;
}
