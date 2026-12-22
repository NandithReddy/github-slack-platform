import { SQSClient, GetQueueUrlCommand } from '@aws-sdk/client-sqs';
import { queueNameFor } from './names.js';
import type { QueueUrls } from './producer.js';

export interface SqsClientOptions {
  region: string;
  endpoint?: string | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
}

export function createSqsClient(o: SqsClientOptions): SQSClient {
  const creds =
    o.accessKeyId && o.secretAccessKey
      ? { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey }
      : undefined;
  return new SQSClient({
    region: o.region,
    ...(o.endpoint ? { endpoint: o.endpoint } : {}),
    ...(creds ? { credentials: creds } : {}),
  });
}

/** Resolve the three priority queue URLs by name (e.g. from LocalStack/SQS at startup). */
export async function resolveQueueUrls(client: SQSClient): Promise<QueueUrls> {
  const [interactive, notification, bulk] = await Promise.all([
    getUrl(client, queueNameFor('interactive')),
    getUrl(client, queueNameFor('notification')),
    getUrl(client, queueNameFor('bulk')),
  ]);
  return { interactive, notification, bulk };
}

async function getUrl(client: SQSClient, name: string): Promise<string> {
  const res = await client.send(new GetQueueUrlCommand({ QueueName: name }));
  if (!res.QueueUrl) {
    throw new Error(`queue not found: ${name}`);
  }
  return res.QueueUrl;
}
