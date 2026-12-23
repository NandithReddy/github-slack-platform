import {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { loadConfig } from '@ghsp/config';
import {
  createLogger,
  createMetrics,
  createHealth,
  createOpsServer,
  type Logger,
} from '@ghsp/observability';
import { parseEnvelope } from '@ghsp/core';
import { createSqsClient, resolveQueueUrls } from '@ghsp/queue';
import { createRedisClient } from '@ghsp/redis';
import {
  createCircuitBreaker,
  createRateLimiter,
  createBackpressureGate,
  createCoalescer,
  createConcurrencyLimiter,
  type ConcurrencyLimiter,
} from '@ghsp/resilience';
import {
  createDynamoClient,
  createS3Client,
  createKmsClient,
  createPgPool,
  createThreadMapStore,
  createVault,
  withTenant,
  listMatchingSubscriptions,
  createApproval,
  setApprovalMessage,
  type Vault,
} from '@ghsp/store';
import { createSlackClient, type SlackClient } from '@ghsp/slack-client';
import type { Pool } from 'pg';
import { handleNotification } from './notify.js';
import { handleDeployRequest, type DeployRequestDeps } from './deploy-request.js';
import type { NotifyDeps } from './deps.js';

interface QueueMessage {
  envelope: unknown;
  payload?: string;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ service: config.SERVICE_NAME });

  const aws = {
    region: config.AWS_REGION,
    endpoint: config.AWS_ENDPOINT_URL,
    accessKeyId: config.AWS_ACCESS_KEY_ID,
    secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
  };

  const sqs = createSqsClient(aws);
  const urls = await resolveQueueUrls(sqs);
  const s3 = createS3Client(aws);
  const pool = createPgPool({ connectionString: config.DATABASE_URL });
  const vault = createVault({ kms: createKmsClient(aws), keyId: config.KMS_TOKEN_KEY_ID });
  const threadMap = createThreadMapStore({
    client: createDynamoClient(aws),
    tableName: config.DDB_THREAD_MAP_TABLE,
  });

  const slackCache = new Map<string, SlackClient>();
  const slackFor = async (tenantId: string): Promise<SlackClient> =>
    getSlackForTenant(tenantId, pool, vault, slackCache);

  // Phase 6 resilience: shared Redis, a per-downstream Slack breaker, per-channel + per-tenant
  // token buckets behind one backpressure gate, a coalescer, and a per-tenant concurrency cap.
  const redis = createRedisClient(config.REDIS_URL);
  const slackBreaker = createCircuitBreaker({
    failureThreshold: config.BREAKER_FAILURE_THRESHOLD,
    cooldownMs: config.BREAKER_COOLDOWN_MS,
    now: () => Date.now(),
  });
  const gate = createBackpressureGate({
    breaker: slackBreaker,
    channelLimiter: createRateLimiter(redis, 'rl:chan'),
    tenantLimiter: createRateLimiter(redis, 'rl:tenant'),
    channelBucket: {
      capacity: config.RL_CHANNEL_CAPACITY,
      refillPerSec: config.RL_CHANNEL_REFILL_PER_SEC,
    },
    tenantBucket: {
      capacity: config.RL_TENANT_CAPACITY,
      refillPerSec: config.RL_TENANT_REFILL_PER_SEC,
    },
    openRetrySeconds: Math.ceil(config.BREAKER_COOLDOWN_MS / 1000),
  });
  const coalescer = createCoalescer(redis, { windowMs: config.COALESCE_WINDOW_MS });
  const concurrency = createConcurrencyLimiter(redis, {
    cap: config.TENANT_CONCURRENCY_CAP,
    leaseMs: config.TENANT_CONCURRENCY_LEASE_MS,
  });

  const notifyDeps: NotifyDeps = {
    listSubscriptions: (tenantId, repo, eventType) =>
      withTenant(pool, tenantId, (c) =>
        listMatchingSubscriptions(c, repo, eventType).then((rows) =>
          rows.map((r) => ({ channelId: r.channel_id, filters: r.filters })),
        ),
      ),
    threadMap,
    slackFor,
    logger,
    gate,
    coalescer,
  };

  const deployDeps: DeployRequestDeps = {
    listSubscriptions: notifyDeps.listSubscriptions,
    createApproval: (tenantId, input) =>
      withTenant(pool, tenantId, (c) =>
        createApproval(c, { tenantId, ...input }).then((row) => ({ id: row.id })),
      ),
    setApprovalMessage: (tenantId, id, channelId, messageTs) =>
      withTenant(pool, tenantId, (c) => setApprovalMessage(c, id, channelId, messageTs)),
    slackFor,
    windowSeconds: config.DEPLOY_APPROVAL_WINDOW_SECONDS,
    logger,
  };

  // Operate (phase 7): metrics + health; an ops HTTP surface when OPS_PORT is set.
  const metrics = createMetrics();
  const health = createHealth({
    postgres: async () => {
      await pool.query('SELECT 1');
      return true;
    },
    redis: async () => {
      await redis.get('__health__');
      return true;
    },
    sqs: async () => {
      await resolveQueueUrls(sqs);
      return true;
    },
  });
  if (config.OPS_PORT !== undefined) {
    createOpsServer({ metrics, health, logger }).listen(config.OPS_PORT, () =>
      logger.info({ port: config.OPS_PORT }, 'worker-notify ops server listening'),
    );
  }
  const messages = metrics.counter('ghsp_notify_messages_total', 'notify messages by outcome');

  logger.info({ queues: ['notification'] }, 'worker-notify listening');
  await pollLoop(sqs, urls.notification, logger, async (m) => {
    try {
      const requeue = await withConcurrency(m, concurrency, logger, () =>
        dispatch(m, s3, config.S3_RAW_PAYLOAD_BUCKET, notifyDeps, deployDeps, logger),
      );
      messages.inc(1, { outcome: requeue === undefined ? 'processed' : 'requeued' });
      return requeue;
    } catch (err) {
      messages.inc(1, { outcome: 'failed' });
      throw err;
    }
  });
}

/** Short bounded requeue delay when a tenant is at its concurrency cap (fairness, S2-1). */
const CONCURRENCY_REQUEUE_SECONDS = 2;

/**
 * Claim a per-tenant concurrency slot before dispatching (fairness, S2-1). If the tenant is at its
 * cap the message is requeued with a short delay so another tenant's work can run — one tenant's
 * flood backs up in the queue instead of starving the worker pool.
 */
async function withConcurrency(
  message: QueueMessage,
  concurrency: ConcurrencyLimiter,
  logger: Logger,
  run: () => Promise<number | undefined>,
): Promise<number | undefined> {
  let tenantId: string | null = null;
  try {
    tenantId = parseEnvelope(message.envelope).tenant_id;
  } catch {
    // Unparseable envelope: let dispatch surface the error (and DLQ it) without a claim.
    return run();
  }
  if (tenantId === null) return run();

  const claimed = await concurrency.acquire(tenantId);
  if (!claimed) {
    logger.warn({ tenant_id: tenantId }, 'tenant at concurrency cap; requeue');
    return CONCURRENCY_REQUEUE_SECONDS;
  }
  try {
    return await run();
  } finally {
    await concurrency.release(tenantId);
  }
}

/** One message's work. Returns a requeue delay (seconds) when rate-limited, else `undefined`. */
async function dispatch(
  message: QueueMessage,
  s3: ReturnType<typeof createS3Client>,
  bucket: string,
  notifyDeps: NotifyDeps,
  deployDeps: DeployRequestDeps,
  logger: Logger,
): Promise<number | undefined> {
  const envelope = parseEnvelope(message.envelope);
  const body = await loadBody(message, s3, bucket);

  if (envelope.source !== 'github') return undefined;
  const payload = JSON.parse(body) as Record<string, unknown>;

  if (envelope.type.startsWith('deployment_protection_rule')) {
    const result = await handleDeployRequest(envelope, payload, deployDeps);
    logger.info({ request_id: envelope.request_id, ...result }, 'deploy request handled');
    return undefined;
  }

  const result = await handleNotification(envelope, payload, notifyDeps);
  if (result.rateLimited) return result.rateLimited.retryAfterSeconds;
  logger.info(
    { request_id: envelope.request_id, type: envelope.type, ...summarize(result) },
    'notification handled',
  );
  return undefined;
}

function summarize(r: {
  channels: number;
  posted: number;
  updated: number;
  repliesPosted: number;
}): Record<string, number> {
  return { channels: r.channels, posted: r.posted, updated: r.updated, replies: r.repliesPosted };
}

/** Load the raw body: inline from the message, or from S3 when the payload was offloaded. */
async function loadBody(
  message: QueueMessage,
  s3: ReturnType<typeof createS3Client>,
  bucket: string,
): Promise<string> {
  if (message.payload !== undefined) return message.payload;
  const envelope = parseEnvelope(message.envelope);
  if (envelope.payload_ref.startsWith('s3://')) {
    const key = envelope.payload_ref.slice(`s3://${bucket}/`.length);
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const body = res.Body as { transformToString(): Promise<string> } | undefined;
    return (await body?.transformToString()) ?? '';
  }
  return '';
}

async function getSlackForTenant(
  tenantId: string,
  pool: Pool,
  vault: Vault,
  cache: Map<string, SlackClient>,
): Promise<SlackClient> {
  const cached = cache.get(tenantId);
  if (cached) return cached;
  const row = await withTenant(pool, tenantId, (c) =>
    c
      .query<{
        bot_token_cipher: string;
      }>('SELECT bot_token_cipher FROM slack_installation WHERE tenant_id = $1 LIMIT 1', [tenantId])
      .then((r) => r.rows[0]),
  );
  if (!row) throw new Error(`no slack installation for tenant ${tenantId}`);
  const token = await vault.decrypt(row.bot_token_cipher);
  const client = createSlackClient({ token, fetch: nodeFetch });
  cache.set(tenantId, client);
  return client;
}

/** Long-poll one queue and process messages until the process exits. */
async function pollLoop(
  sqs: SQSClient,
  queueUrl: string,
  logger: Logger,
  handle: (m: QueueMessage) => Promise<number | undefined>,
): Promise<void> {
  for (;;) {
    const res = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
      }),
    );
    for (const m of res.Messages ?? []) {
      if (!m.Body || !m.ReceiptHandle) continue;
      try {
        const requeueAfter = await handle(JSON.parse(m.Body) as QueueMessage);
        if (requeueAfter !== undefined) {
          await sqs.send(
            new ChangeMessageVisibilityCommand({
              QueueUrl: queueUrl,
              ReceiptHandle: m.ReceiptHandle,
              VisibilityTimeout: Math.min(Math.ceil(requeueAfter), 900),
            }),
          );
          continue; // leave on the queue; it reappears after the delay
        }
        await sqs.send(
          new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }),
        );
      } catch (err) {
        // Leave the message for redelivery (visibility timeout) → retries, then DLQ.
        logger.error({ err }, 'message processing failed; leaving for redelivery');
      }
    }
  }
}

/** Node's global fetch, adapted to the clients' minimal fetch shape. */
const nodeFetch = async (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<{
  status: number;
  headers: { get(n: string): string | null };
  json(): Promise<unknown>;
}> => {
  const requestInit: RequestInit = { method: init.method, headers: init.headers };
  if (init.body !== undefined) requestInit.body = init.body;
  const res = await fetch(url, requestInit);
  return {
    status: res.status,
    headers: { get: (n) => res.headers.get(n) },
    json: () => res.json(),
  };
};

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
