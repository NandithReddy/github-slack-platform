import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createDynamoClient } from '../src/client.js';
import { createThreadMapStore, type ThreadKey } from '../src/thread-map.js';

const endpoint = process.env['AWS_ENDPOINT_URL'];
const suite = endpoint ? describe : describe.skip;

suite('thread_map (LocalStack DynamoDB)', () => {
  const client = createDynamoClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint,
    accessKeyId: process.env['AWS_ACCESS_KEY_ID'] ?? 'test',
    secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'] ?? 'test',
  });
  const store = createThreadMapStore({ client, tableName: 'ghsp-thread-map' });

  function key(): ThreadKey {
    return {
      tenantId: randomUUID(),
      resourceKey: `pr:acme/web#${Math.floor(Math.random() * 1e6)}`,
      channelId: 'C123',
    };
  }

  it('first-post is atomic: only one of two concurrent claimers wins (S1-2)', async () => {
    const k = key();
    const [a, b] = await Promise.all([store.claimThread(k), store.claimThread(k)]);
    const winners = [a, b].filter((r) => r.claimed);
    expect(winners).toHaveLength(1);

    // The loser sees the existing (claiming) entry rather than creating a second parent.
    const loser = [a, b].find((r) => !r.claimed);
    expect(loser?.entry?.state).toBe('claiming');
  });

  it('commit records the ts and version; getThread reads it back', async () => {
    const k = key();
    await store.claimThread(k);
    await store.commitThread(k, '1700000000.000100', 5);
    const entry = await store.getThread(k);
    expect(entry?.ts).toBe('1700000000.000100');
    expect(entry?.state).toBe('posted');
    expect(entry?.stateVersion).toBe(5);
  });

  it('version guard refuses an older render and accepts a newer one (S1-4)', async () => {
    const k = key();
    await store.claimThread(k);
    await store.commitThread(k, '1700000000.000200', 5);

    expect(await store.tryAdvanceVersion(k, 3)).toBe(false); // stale, refused
    expect((await store.getThread(k))?.stateVersion).toBe(5);

    expect(await store.tryAdvanceVersion(k, 7)).toBe(true); // newer, accepted
    expect((await store.getThread(k))?.stateVersion).toBe(7);
  });
});
