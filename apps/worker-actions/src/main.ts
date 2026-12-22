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
  createS3Client,
  createKmsClient,
  createPgPool,
  createVault,
  withTenant,
  findTenantBySlackTeam,
  getPolicy,
  appendAudit,
  createSubscription,
  deleteSubscription,
  listSubscriptions,
  type Vault,
} from '@ghsp/store';
import { createSlackClient, type SlackClient } from '@ghsp/slack-client';
import { createGithubUserActions } from '@ghsp/github-client';
import type { Pool } from 'pg';
import { handleCommand, parseSlashCommand, type CommandDeps } from './command.js';
import { handleInteraction, handleViewSubmission } from './interaction.js';
import type { ActionDeps } from './deps.js';
import { obj, str } from './payload.js';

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

  const slackCache = new Map<string, SlackClient>();
  const slackFor = (tenantId: string): Promise<SlackClient> =>
    getSlackForTenant(tenantId, pool, vault, slackCache);
  // response_url replies need no token, so a tokenless client suffices.
  const responder = createSlackClient({ token: '', fetch: nodeFetch });
  const postResponse = (url: string, text: string): Promise<void> =>
    responder.replyViaResponseUrl(url, { text, responseType: 'ephemeral' });

  const resolveTenant = (teamId: string): Promise<string | undefined> =>
    findTenantBySlackTeam(pool, teamId).then((t) => t?.tenant_id);

  const actionDeps: ActionDeps = {
    resolveTenant,
    userTokenFor: (tenantId, slackUserId) =>
      withTenant(pool, tenantId, (c) =>
        c
          .query<{
            user_token_cipher: string;
          }>(
            'SELECT user_token_cipher FROM user_link WHERE tenant_id = $1 AND slack_user_id = $2 LIMIT 1',
            [tenantId, slackUserId],
          )
          .then((r) => r.rows[0]),
      ).then((row) => (row ? vault.decrypt(row.user_token_cipher) : undefined)),
    getPolicy: (tenantId) => withTenant(pool, tenantId, (c) => getPolicy(c, tenantId)),
    appendAudit: (tenantId, entry) =>
      withTenant(pool, tenantId, (c) => appendAudit(c, { tenantId, ...entry })),
    githubActionsFor: (token) => createGithubUserActions({ token, fetch: nodeFetch }),
    slackFor,
    postResponse,
    logger,
  };

  const commandDeps: CommandDeps = {
    resolveTenant,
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

  logger.info({ queues: ['interactive'] }, 'worker-actions listening');
  await pollLoop(sqs, urls.interactive, logger, (m) =>
    dispatch(m, s3, config.S3_RAW_PAYLOAD_BUCKET, actionDeps, commandDeps, logger),
  );
}

/** One message's work. Returns a requeue delay (seconds) when rate-limited, else `undefined`. */
async function dispatch(
  message: QueueMessage,
  s3: ReturnType<typeof createS3Client>,
  bucket: string,
  actionDeps: ActionDeps,
  commandDeps: CommandDeps,
  logger: Logger,
): Promise<number | undefined> {
  const envelope = parseEnvelope(message.envelope);
  const body = await loadBody(message, s3, bucket);

  if (envelope.source !== 'slack') return undefined;

  if (envelope.type === 'slack.command') {
    await handleCommand(parseSlashCommand(new URLSearchParams(body)), commandDeps);
    return undefined;
  }

  if (envelope.type === 'slack.interaction') {
    const raw = new URLSearchParams(body).get('payload');
    if (!raw) return undefined;
    const payload = JSON.parse(raw) as Record<string, unknown>;
    const type = str(obj(payload)?.['type']);
    const result =
      type === 'view_submission'
        ? await handleViewSubmission(payload, actionDeps, envelope.request_id)
        : type === 'block_actions'
          ? await handleInteraction(payload, actionDeps, envelope.request_id)
          : { outcome: 'ignored' as const };
    logger.info(
      { request_id: envelope.request_id, interaction: type, outcome: result.outcome },
      'interaction handled',
    );
  }
  return undefined;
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
    const payloadBody = res.Body as { transformToString(): Promise<string> } | undefined;
    return (await payloadBody?.transformToString()) ?? '';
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
