import { describe, it, expect } from 'vitest';
import { buildEnvelope } from '@ghsp/core';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  createQueueProducer,
  EnqueueError,
  type SqsLike,
  type QueueMessage,
} from '../src/producer.js';

const urls = {
  interactive: 'http://localhost:4566/000000000000/ghsp-interactive',
  notification: 'http://localhost:4566/000000000000/ghsp-notification',
  bulk: 'http://localhost:4566/000000000000/ghsp-bulk',
};

function envelope() {
  return buildEnvelope({
    source: 'github',
    type: 'pull_request.opened',
    delivery_id: 'd1',
    resource_key: 'pr:a/b#1',
    payload_ref: 'inline',
  });
}

describe('createQueueProducer', () => {
  it('sends to the queue URL for the chosen priority with the envelope as body', async () => {
    const sent: SendMessageCommand[] = [];
    const client: SqsLike = {
      async send(command) {
        sent.push(command);
        return {};
      },
    };
    const producer = createQueueProducer({ client, urls });

    await producer.enqueue('notification', envelope(), { inlineBody: '{"raw":true}' });

    expect(sent).toHaveLength(1);
    const input = sent[0]?.input;
    expect(input?.QueueUrl).toBe(urls.notification);
    const message = JSON.parse(input?.MessageBody ?? '{}') as QueueMessage;
    expect(message.envelope.type).toBe('pull_request.opened');
    expect(message.envelope.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(message.payload).toBe('{"raw":true}');
  });

  it('omits payload when no inline body is given', async () => {
    let body = '';
    const client: SqsLike = {
      async send(command) {
        body = command.input.MessageBody ?? '';
        return {};
      },
    };
    const producer = createQueueProducer({ client, urls });
    await producer.enqueue('interactive', envelope());
    const message = JSON.parse(body) as QueueMessage;
    expect(message.payload).toBeUndefined();
  });

  it('wraps send failures in EnqueueError', async () => {
    const client: SqsLike = {
      async send() {
        throw new Error('network down');
      },
    };
    const producer = createQueueProducer({ client, urls });
    await expect(producer.enqueue('bulk', envelope())).rejects.toBeInstanceOf(EnqueueError);
  });
});
