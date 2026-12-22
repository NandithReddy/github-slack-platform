import {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { loadConfig } from '@ghsp/config';
import { createLogger, type Logger } from '@ghsp/observability';
import { parseEnvelope } from '@ghsp/core';
import { createSqsClient, resolveQueueUrls } from '@ghsp/queue';
import {
  createDynamoClient,
  createS3Client,
  createKmsClient,
  createPgPool,
  createThreadMapStore,
  createVault,
  withTenant,
  findTenantBySlackTeam,
  listMatchingSubscriptions,
  createSubscription,
  deleteSubscription,
  listSubscriptions,
  type Vault,
} from '@ghsp/store';
import { createSlackClient, type SlackClient } from '@ghsp/slack-client';
import type { Pool } from 'pg';
import { handleNotification } from './notify.js';
import { handleCommand, parseSlashCommand } from './command.js';
import type { NotifyDeps } from './deps.js';
import type { CommandDeps } from './command.js';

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
  // response_url replies need no token, so a tokenless client suffices.
  const responder = createSlackClient({ token: '', fetch: nodeFetch });
  const postResponse = (url: string, text: string): Promise<void> =>
    responder.replyViaResponseUrl(url, { text, responseType: 'ephemeral' });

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
  };

  const commandDeps: CommandDeps = {
    resolveTenant: (teamId) => findTenantBySlackTeam(pool, teamId).then((t) => t?.tenant_id),
    createSubscription: (tenantId, input) =>
      withTenant(pool, tenantId, (c) =>
        createSubscription(c, { tenantId, ...input }).then(() => undefined),
      ),
    deleteSubscription: (tenantId, input) =>
      withTenant(pool, tenantId, (c) => deleteSubscription(c, input)),
    listChannelSubscriptions: (tenantId, channelId) =>
      withTenant(pool, tenantId, (c) =>
        listSubscriptions(c, channelId).then((rows) =>
          rows.map((r) => ({ repo: r.repo, event_types: r.event_types })),
        ),
      ),
    slackFor,
    postResponse,
    logger,
  };

  logger.info({ queues: ['notification', 'interactive'] }, 'worker-notify listening');
  await Promise.all([
    pollLoop(sqs, urls.notification, logger, (m) =>
      dispatch(m, s3, config.S3_RAW_PAYLOAD_BUCKET, notifyDeps, commandDeps, logger),
    ),
    pollLoop(sqs, urls.interactive, logger, (m) =>
      dispatch(m, s3, config.S3_RAW_PAYLOAD_BUCKET, notifyDeps, commandDeps, logger),
    ),
  ]);
}

/** One message's work. Returns a requeue delay (seconds) when rate-limited, else `undefined`. */
async function dispatch(
  message: QueueMessage,
  s3: ReturnType<typeof createS3Client>,
  bucket: string,
  notifyDeps: NotifyDeps,
  commandDeps: CommandDeps,
  logger: Logger,
): Promise<number | undefined> {
  const envelope = parseEnvelope(message.envelope);
  const body = await loadBody(message, s3, bucket);

  if (envelope.source === 'slack' && envelope.type === 'slack.command') {
    await handleCommand(parseSlashCommand(new URLSearchParams(body)), commandDeps);
    return undefined;
  }

  if (envelope.source === 'github') {
    const payload = JSON.parse(body) as Record<string, unknown>;
    const result = await handleNotification(envelope, payload, notifyDeps);
    if (result.rateLimited) return result.rateLimited.retryAfterSeconds;
    logger.info(
      { request_id: envelope.request_id, type: envelope.type, ...summarize(result) },
      'notification handled',
    );
  }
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
