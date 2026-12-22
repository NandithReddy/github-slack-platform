import {
  type DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
  GetItemCommand,
  ConditionalCheckFailedException,
} from '@aws-sdk/client-dynamodb';

/**
 * thread_map (ARCHITECTURE §5; REVIEW S1-2, S1-4). Maps a resource (`tenant#resource_key`) in a
 * channel to the Slack parent message `ts`, so later events edit that message and reply in-thread.
 *
 * - **Atomic first-post (S1-2):** `claimThread` does a conditional put so only one worker posts the
 *   parent under at-least-once delivery. A claim carries a short lease; if the claimer crashes, the
 *   lease expiry lets another worker re-claim.
 * - **State-version guard (S1-4):** `tryAdvanceVersion` advances the stored `state_version` only
 *   when the incoming version is newer, so a stale render can never overwrite a newer one.
 *
 * Metadata only (D-5): we store the `ts` and version, never message text.
 */
export interface ThreadKey {
  tenantId: string;
  resourceKey: string;
  channelId: string;
}

export interface ThreadEntry {
  ts: string | undefined;
  stateVersion: number;
  state: 'claiming' | 'posted';
}

export interface ThreadMapStore {
  /** Claim the right to post the parent. `claimed:false` returns the existing entry. */
  claimThread(key: ThreadKey): Promise<{ claimed: boolean; entry: ThreadEntry | undefined }>;
  /** After posting, record the Slack `ts` and the first state version. */
  commitThread(key: ThreadKey, ts: string, stateVersion: number): Promise<void>;
  getThread(key: ThreadKey): Promise<ThreadEntry | undefined>;
  /** Advance to `stateVersion` only if it is newer than stored; returns whether it advanced. */
  tryAdvanceVersion(key: ThreadKey, stateVersion: number): Promise<boolean>;
}

/** Default claim lease: long enough to post a Slack message, short enough to recover a crash. */
export const CLAIM_LEASE_SECONDS = 30;

function pk(key: ThreadKey): string {
  return `${key.tenantId}#${key.resourceKey}`;
}

export function createThreadMapStore(opts: {
  client: DynamoDBClient;
  tableName: string;
  leaseSeconds?: number;
  now?: () => number;
}): ThreadMapStore {
  const lease = opts.leaseSeconds ?? CLAIM_LEASE_SECONDS;
  const now = opts.now ?? (() => Date.now());

  async function read(key: ThreadKey): Promise<ThreadEntry | undefined> {
    const res = await opts.client.send(
      new GetItemCommand({
        TableName: opts.tableName,
        Key: { pk: { S: pk(key) }, channel_id: { S: key.channelId } },
      }),
    );
    if (!res.Item) return undefined;
    const ts = res.Item['ts']?.S;
    return {
      ts,
      stateVersion: Number(res.Item['state_version']?.N ?? '0'),
      state: (res.Item['state']?.S as ThreadEntry['state']) ?? 'posted',
    };
  }

  return {
    async claimThread(key) {
      const nowMs = now();
      const leaseExpires = Math.floor(nowMs / 1000) + lease;
      try {
        await opts.client.send(
          new PutItemCommand({
            TableName: opts.tableName,
            Item: {
              pk: { S: pk(key) },
              channel_id: { S: key.channelId },
              state: { S: 'claiming' },
              state_version: { N: '0' },
              lease_expires_at: { N: String(leaseExpires) },
              updated_at: { S: new Date(nowMs).toISOString() },
            },
            // Win if no entry exists, or if a prior claim's lease has expired (crash recovery).
            ConditionExpression:
              'attribute_not_exists(pk) OR (#s = :claiming AND lease_expires_at < :now)',
            ExpressionAttributeNames: { '#s': 'state' },
            ExpressionAttributeValues: {
              ':claiming': { S: 'claiming' },
              ':now': { N: String(Math.floor(nowMs / 1000)) },
            },
          }),
        );
        return { claimed: true, entry: undefined };
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) {
          return { claimed: false, entry: await read(key) };
        }
        throw err;
      }
    },

    async commitThread(key, ts, stateVersion) {
      await opts.client.send(
        new UpdateItemCommand({
          TableName: opts.tableName,
          Key: { pk: { S: pk(key) }, channel_id: { S: key.channelId } },
          UpdateExpression:
            'SET ts = :ts, #s = :posted, state_version = :v, updated_at = :at REMOVE lease_expires_at',
          ExpressionAttributeNames: { '#s': 'state' },
          ExpressionAttributeValues: {
            ':ts': { S: ts },
            ':posted': { S: 'posted' },
            ':v': { N: String(stateVersion) },
            ':at': { S: new Date(now()).toISOString() },
          },
        }),
      );
    },

    getThread: read,

    async tryAdvanceVersion(key, stateVersion) {
      try {
        await opts.client.send(
          new UpdateItemCommand({
            TableName: opts.tableName,
            Key: { pk: { S: pk(key) }, channel_id: { S: key.channelId } },
            UpdateExpression: 'SET state_version = :v, updated_at = :at',
            ConditionExpression: 'attribute_exists(pk) AND state_version < :v',
            ExpressionAttributeValues: {
              ':v': { N: String(stateVersion) },
              ':at': { S: new Date(now()).toISOString() },
            },
          }),
        );
        return true;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return false;
        throw err;
      }
    },
  };
}
