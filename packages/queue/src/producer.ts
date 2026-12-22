import { SendMessageCommand } from '@aws-sdk/client-sqs';
import type { EventEnvelope } from '@ghsp/core';
import type { Priority } from './names.js';

export interface QueueUrls {
  interactive: string;
  notification: string;
  bulk: string;
}

/** The message body placed on the queue: the envelope, plus the raw payload when carried inline. */
export interface QueueMessage {
  envelope: EventEnvelope;
  payload?: string;
}

export interface EnqueueOptions {
  inlineBody?: string | undefined;
}

export class EnqueueError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'EnqueueError';
  }
}

/** Minimal structural type the real `SQSClient` satisfies, so tests can inject a fake. */
export interface SqsLike {
  send(command: SendMessageCommand): Promise<unknown>;
}

export interface QueueProducer {
  enqueue(priority: Priority, envelope: EventEnvelope, options?: EnqueueOptions): Promise<void>;
}

export function createQueueProducer(opts: { client: SqsLike; urls: QueueUrls }): QueueProducer {
  return {
    async enqueue(priority, envelope, options) {
      const url = opts.urls[priority];
      const message: QueueMessage = {
        envelope,
        ...(options?.inlineBody ? { payload: options.inlineBody } : {}),
      };
      try {
        await opts.client.send(
          new SendMessageCommand({ QueueUrl: url, MessageBody: JSON.stringify(message) }),
        );
      } catch (err) {
        throw new EnqueueError(`failed to enqueue to ${priority} queue`, err);
      }
    },
  };
}
