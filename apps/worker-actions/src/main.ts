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
import { parseEnvelope, isDeployActionId } from '@ghsp/core';
import { createSqsClient, resolveQueueUrls } from '@ghsp/queue';
import { createRedisClient, type RedisLike } from '@ghsp/redis';
import { createScheduler } from '@ghsp/resilience';
import {
  createS3Client,
  createKmsClient,
  createPgPool,
  createVault,
  withTenant,
  withLeaderLock,
  findTenantBySlackTeam,
  getPolicy,
  appendAudit,
  createSubscription,
  deleteSubscription,
  listSubscriptions,
  getApproval,
  decideApproval,
  reopenApproval,
  listExpiredApprovals,
  listApprovers,
  type Vault,
} from '@ghsp/store';
import { createSlackClient, type SlackClient } from '@ghsp/slack-client';
import {
  createGithubUserActions,
  createGithubReader,
  createGithubClient,
  type GithubClient,
} from '@ghsp/github-client';
import type { Pool } from 'pg';
import { handleCommand, parseSlashCommand, type CommandDeps } from './command.js';
import { handleInteraction, handleViewSubmission } from './interaction.js';
import { handleDeployDecision, type DeployDeps } from './deploy.js';
import { handleLinkShared, type UnfurlDeps, type CacheStore } from './unfurl.js';
import { sweepExpiredApprovals, type SweepDeps } from './sweep.js';
import type { ActionDeps } from './deps.js';
import { obj, str, arr } from './payload.js';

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

  const userTokenFor = (tenantId: string, slackUserId: string): Promise<string | undefined> =>
    withTenant(pool, tenantId, (c) =>
      c
        .query<{
          user_token_cipher: string;
        }>(
          'SELECT user_token_cipher FROM user_link WHERE tenant_id = $1 AND slack_user_id = $2 LIMIT 1',
          [tenantId, slackUserId],
        )
        .then((r) => r.rows[0]),
    ).then((row) => (row ? vault.decrypt(row.user_token_cipher) : undefined));

  const userGithubLogin = (tenantId: string, slackUserId: string): Promise<string | undefined> =>
    withTenant(pool, tenantId, (c) =>
      c
        .query<{
          github_login: string | null;
        }>(
          'SELECT github_login FROM user_link WHERE tenant_id = $1 AND slack_user_id = $2 LIMIT 1',
          [tenantId, slackUserId],
        )
        .then((r) => r.rows[0]?.github_login ?? undefined),
    );

  // Installation-token GitHub client per tenant, for the deploy review callback (App reviews its
  // own rule). Credentials come from config; the installation id is the tenant's.
  const ghAppCache = new Map<number, GithubClient>();
  const reviewDeployment: DeployDeps['reviewDeployment'] = async (
    tenantId,
    repo,
    runId,
    review,
  ) => {
    if (!config.GITHUB_APP_ID || !config.GITHUB_APP_PRIVATE_KEY) {
      throw new Error('GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are required for deploy approvals');
    }
    const installationId = await withTenant(pool, tenantId, (c) =>
      c
        .query<{
          installation_id: string;
        }>('SELECT installation_id FROM github_installation WHERE tenant_id = $1 LIMIT 1', [
          tenantId,
        ])
        .then((r) => r.rows[0]?.installation_id),
    );
    if (!installationId) throw new Error(`no github installation for tenant ${tenantId}`);
    const id = Number(installationId);
    let client = ghAppCache.get(id);
    if (!client) {
      client = createGithubClient({
        appId: config.GITHUB_APP_ID,
        privateKeyPem: config.GITHUB_APP_PRIVATE_KEY,
        installationId: id,
        fetch: nodeFetch,
      });
      ghAppCache.set(id, client);
    }
    await client.reviewDeployment(repo, runId, review);
  };

  const actionDeps: ActionDeps = {
    resolveTenant,
    userTokenFor,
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

  const deployDeps: DeployDeps = {
    resolveTenant,
    getApproval: (tenantId, id) => withTenant(pool, tenantId, (c) => getApproval(c, id)),
    claimDecision: (tenantId, id, state, decidedBy) =>
      withTenant(pool, tenantId, (c) => decideApproval(c, id, state, decidedBy, new Date())),
    reopen: (tenantId, id) => withTenant(pool, tenantId, (c) => reopenApproval(c, id)),
    listApprovers: (tenantId) => withTenant(pool, tenantId, (c) => listApprovers(c, tenantId)),
    userGithubLogin,
    reviewDeployment,
    appendAudit: (tenantId, entry) =>
      withTenant(pool, tenantId, (c) => appendAudit(c, { tenantId, ...entry })),
    slackFor,
    postResponse,
    logger,
  };

  // Redis-backed unfurl cache (phase 6, §8): multi-instance de-duplication behind the same
  // CacheStore interface the in-memory cache used to satisfy.
  const redis = createRedisClient(config.REDIS_URL);
  const cache = createRedisCache(redis, 'unfurl');
  const unfurlDeps: UnfurlDeps = {
    resolveTenant,
    userTokenFor,
    readerFor: (token) => createGithubReader({ token, fetch: nodeFetch }),
    slackFor,
    cache,
    logger,
  };

  const sweepDeps: SweepDeps = {
    listExpired: (nowDate) => listExpiredApprovals(pool, nowDate),
    markExpired: (tenantId, id, nowDate) =>
      withTenant(pool, tenantId, (c) => decideApproval(c, id, 'expired', null, nowDate)).then(
        (r) => r !== undefined,
      ),
    slackFor,
    logger,
  };
  // Durable scheduler (phase 6, §7): the deploy-approval expiry sweep runs on a single instance via
  // a Postgres advisory leader lock, replacing the per-instance setInterval.
  if (config.SCHEDULER_ENABLED) {
    const scheduler = createScheduler({
      leaderLock: (work) => withLeaderLock(pool, SCHEDULER_LOCK_KEY, work),
      now: () => Date.now(),
      logger,
    });
    scheduler.register('deploy-approval-expiry', 60_000, () =>
      sweepExpiredApprovals(sweepDeps, new Date()).then(() => undefined),
    );
    scheduler.start(config.SCHEDULER_TICK_MS);
  }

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
      logger.info({ port: config.OPS_PORT }, 'worker-actions ops server listening'),
    );
  }
  const messages = metrics.counter('ghsp_actions_messages_total', 'action messages by outcome');

  logger.info({ queues: ['interactive'] }, 'worker-actions listening');
  await pollLoop(sqs, urls.interactive, logger, async (m) => {
    try {
      const requeue = await dispatch(
        m,
        s3,
        config.S3_RAW_PAYLOAD_BUCKET,
        actionDeps,
        commandDeps,
        deployDeps,
        unfurlDeps,
        logger,
      );
      messages.inc(1, { outcome: requeue === undefined ? 'processed' : 'requeued' });
      return requeue;
    } catch (err) {
      messages.inc(1, { outcome: 'failed' });
      throw err;
    }
  });
}

/** Advisory-lock key for the worker-actions scheduler leader election (distinct from migrations). */
const SCHEDULER_LOCK_KEY = 606060;

/** A Redis-backed TTL cache implementing the unfurl `CacheStore` (phase 6, §8). */
function createRedisCache(redis: RedisLike, prefix: string): CacheStore {
  return {
    async get(key) {
      return (await redis.get(`${prefix}:${key}`)) ?? undefined;
    },
    async set(key, value, ttlSeconds) {
      await redis.set(`${prefix}:${key}`, value, { ex: ttlSeconds });
    },
  };
}

/** One message's work. Returns a requeue delay (seconds) when rate-limited, else `undefined`. */
async function dispatch(
  message: QueueMessage,
  s3: ReturnType<typeof createS3Client>,
  bucket: string,
  actionDeps: ActionDeps,
  commandDeps: CommandDeps,
  deployDeps: DeployDeps,
  unfurlDeps: UnfurlDeps,
  logger: Logger,
): Promise<number | undefined> {
  const envelope = parseEnvelope(message.envelope);
  const body = await loadBody(message, s3, bucket);

  if (envelope.source !== 'slack') return undefined;

  if (envelope.type === 'slack.command') {
    await handleCommand(parseSlashCommand(new URLSearchParams(body)), commandDeps);
    return undefined;
  }

  if (envelope.type === 'link_shared') {
    const payload = JSON.parse(body) as Record<string, unknown>;
    const result = await handleLinkShared(payload, unfurlDeps);
    logger.info({ request_id: envelope.request_id, ...result }, 'link_shared handled');
    return undefined;
  }

  if (envelope.type === 'slack.interaction') {
    const raw = new URLSearchParams(body).get('payload');
    if (!raw) return undefined;
    const payload = JSON.parse(raw) as Record<string, unknown>;
    const type = str(obj(payload)?.['type']);
    if (type === 'view_submission') {
      const result = await handleViewSubmission(payload, actionDeps, envelope.request_id);
      logger.info(
        { request_id: envelope.request_id, interaction: type, outcome: result.outcome },
        'interaction handled',
      );
      return undefined;
    }
    if (type === 'block_actions') {
      // A deploy approve/reject routes to the deploy pipeline; everything else to the actions one.
      const actionId = str(obj(arr(payload['actions'])?.[0])?.['action_id']) ?? '';
      const result = isDeployActionId(actionId)
        ? await handleDeployDecision(payload, deployDeps, envelope.request_id)
        : await handleInteraction(payload, actionDeps, envelope.request_id);
      logger.info(
        {
          request_id: envelope.request_id,
          interaction: type,
          action: actionId,
          outcome: result.outcome,
        },
        'interaction handled',
      );
    }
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
