import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client } from '../src/client.js';
import { createRawPayloadStore } from '../src/raw-payload.js';

const endpoint = process.env['AWS_ENDPOINT_URL'];
const suite = endpoint ? describe : describe.skip;

suite('raw payload offload (LocalStack S3)', () => {
  const client = createS3Client({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint,
    accessKeyId: process.env['AWS_ACCESS_KEY_ID'] ?? 'test',
    secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'] ?? 'test',
  });
  const bucket = process.env['S3_RAW_PAYLOAD_BUCKET'] ?? 'ghsp-raw-payloads';
  const store = createRawPayloadStore({ client, bucket, inlineMaxBytes: 1024 });

  it('keeps a small payload inline', async () => {
    const res = await store.offloadIfLarge(`small-${randomUUID()}`, Buffer.from('tiny'));
    expect(res.inline).toBe(true);
    expect(res.payloadRef).toBe('inline');
  });

  it('offloads a large payload to S3 and the object is readable', async () => {
    const key = `large-${randomUUID()}`;
    const big = Buffer.alloc(4096, 0x61); // 4 KiB > 1 KiB threshold
    const res = await store.offloadIfLarge(key, big);

    expect(res.inline).toBe(false);
    expect(res.payloadRef).toBe(`s3://${bucket}/raw/${key}`);

    const got = await client.send(new GetObjectCommand({ Bucket: bucket, Key: `raw/${key}` }));
    const body = await got.Body?.transformToByteArray();
    expect(body?.length).toBe(big.length);
  });
});
