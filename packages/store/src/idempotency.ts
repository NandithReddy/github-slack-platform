import {
  type DynamoDBClient,
  PutItemCommand,
  ConditionalCheckFailedException,
} from '@aws-sdk/client-dynamodb';

/**
 * Idempotency via a DynamoDB conditional put (ARCHITECTURE §5, ADR 0003). The first write of a
 * delivery id wins; a duplicate fails the `attribute_not_exists` condition and is reported as
 * `firstSeen: false`. Records expire after 7 days (TTL on `expires_at`).
 */
export interface IdempotencyMeta {
  requestId: string;
  source: string;
  type: string;
}

export interface IdempotencyStore {
  putIfAbsent(deliveryId: string, meta: IdempotencyMeta): Promise<{ firstSeen: boolean }>;
}

export const IDEMPOTENCY_TTL_SECONDS = 7 * 24 * 60 * 60;

export function createIdempotencyStore(opts: {
  client: DynamoDBClient;
  tableName: string;
  ttlSeconds?: number;
  now?: () => number;
}): IdempotencyStore {
  const ttl = opts.ttlSeconds ?? IDEMPOTENCY_TTL_SECONDS;
  const now = opts.now ?? (() => Date.now());

  return {
    async putIfAbsent(deliveryId, meta) {
      const nowMs = now();
      const expiresAt = Math.floor(nowMs / 1000) + ttl;
      try {
        await opts.client.send(
          new PutItemCommand({
            TableName: opts.tableName,
            Item: {
              delivery_id: { S: deliveryId },
              request_id: { S: meta.requestId },
              source: { S: meta.source },
              type: { S: meta.type },
              received_at: { S: new Date(nowMs).toISOString() },
              expires_at: { N: String(expiresAt) },
            },
            ConditionExpression: 'attribute_not_exists(delivery_id)',
          }),
        );
        return { firstSeen: true };
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) {
          return { firstSeen: false };
        }
        throw err;
      }
    },
  };
}
