import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createDynamoClient } from '../src/client.js';
import { createIdempotencyStore } from '../src/idempotency.js';

// Integration test against LocalStack. Runs only when AWS_ENDPOINT_URL is set
// (e.g. after `make dev`); skipped in CI until a LocalStack service is wired in.
const endpoint = process.env['AWS_ENDPOINT_URL'];
const suite = endpoint ? describe : describe.skip;

suite('idempotency (LocalStack DynamoDB)', () => {
  const client = createDynamoClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint,
    accessKeyId: process.env['AWS_ACCESS_KEY_ID'] ?? 'test',
    secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'] ?? 'test',
  });
  const store = createIdempotencyStore({
    client,
    tableName: process.env['DDB_IDEMPOTENCY_TABLE'] ?? 'ghsp-idempotency',
  });

  it('accepts a new delivery id once and rejects the duplicate', async () => {
    const id = `int-${randomUUID()}`;
    const meta = { requestId: randomUUID(), source: 'github', type: 'pull_request.opened' };

    const first = await store.putIfAbsent(id, meta);
    expect(first.firstSeen).toBe(true);

    const second = await store.putIfAbsent(id, meta);
    expect(second.firstSeen).toBe(false);
  });
});
