import { describe, it, expect, beforeAll } from 'vitest';
import {
  SendMessageCommand,
  ReceiveMessageCommand,
  PurgeQueueCommand,
  GetQueueUrlCommand,
} from '@aws-sdk/client-sqs';
import { createSqsClient } from '../src/client.js';
import { replayDeadLetters } from '../src/replay.js';

// Integration test against LocalStack SQS. Runs only when AWS_ENDPOINT_URL is set (e.g. after
// `make dev`); skipped in CI until a LocalStack service is wired in.
const endpoint = process.env['AWS_ENDPOINT_URL'];
const suite = endpoint ? describe : describe.skip;

suite('replayDeadLetters (LocalStack SQS)', () => {
  const sqs = createSqsClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint,
    accessKeyId: process.env['AWS_ACCESS_KEY_ID'] ?? 'test',
    secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'] ?? 'test',
  });

  async function url(name: string): Promise<string> {
    const res = await sqs.send(new GetQueueUrlCommand({ QueueName: name }));
    return res.QueueUrl as string;
  }

  beforeAll(async () => {
    // Start from empty source + DLQ so counts are deterministic.
    await sqs.send(new PurgeQueueCommand({ QueueUrl: await url('ghsp-bulk') }));
    await sqs.send(new PurgeQueueCommand({ QueueUrl: await url('ghsp-bulk-dlq') }));
  });

  it('moves messages from the DLQ back to the source queue', async () => {
    const dlqUrl = await url('ghsp-bulk-dlq');
    const sourceUrl = await url('ghsp-bulk');
    for (const body of ['one', 'two', 'three']) {
      await sqs.send(new SendMessageCommand({ QueueUrl: dlqUrl, MessageBody: body }));
    }

    const res = await replayDeadLetters(sqs, { priority: 'bulk', max: 100 });
    expect(res.moved).toBe(3);

    // Drain the source and confirm the three bodies arrived.
    const got = new Set<string>();
    for (let i = 0; i < 5 && got.size < 3; i++) {
      const recv = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: sourceUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 1,
        }),
      );
      for (const m of recv.Messages ?? []) if (m.Body) got.add(m.Body);
    }
    expect([...got].sort()).toEqual(['one', 'three', 'two']);
  });
});
