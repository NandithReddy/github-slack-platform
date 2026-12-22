import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ReceiveMessageCommand, PurgeQueueCommand } from '@aws-sdk/client-sqs';
import { buildEnvelope } from '@ghsp/core';
import { createSqsClient, resolveQueueUrls } from '../src/client.js';
import { createQueueProducer, type QueueMessage, type SqsLike } from '../src/producer.js';

const endpoint = process.env['AWS_ENDPOINT_URL'];
const suite = endpoint ? describe : describe.skip;

suite('enqueue (LocalStack SQS)', () => {
  it('sends an envelope that can be received from the notification queue', async () => {
    const client = createSqsClient({
      region: process.env['AWS_REGION'] ?? 'us-east-1',
      endpoint,
      accessKeyId: process.env['AWS_ACCESS_KEY_ID'] ?? 'test',
      secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'] ?? 'test',
    });
    const urls = await resolveQueueUrls(client);
    await client.send(new PurgeQueueCommand({ QueueUrl: urls.notification }));

    const producer = createQueueProducer({ client: client as unknown as SqsLike, urls });
    const marker = randomUUID();
    await producer.enqueue(
      'notification',
      buildEnvelope({
        source: 'github',
        type: 'pull_request.opened',
        delivery_id: marker,
        resource_key: 'pr:a/b#1',
        payload_ref: 'inline',
      }),
    );

    const received = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: urls.notification,
        WaitTimeSeconds: 5,
        MaxNumberOfMessages: 1,
      }),
    );
    const bodyText = received.Messages?.[0]?.Body ?? '{}';
    const message = JSON.parse(bodyText) as QueueMessage;
    expect(message.envelope.delivery_id).toBe(marker);
  });
});
