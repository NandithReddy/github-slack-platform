import { loadConfig } from '@ghsp/config';
import { createLogger, createMetrics, createHealth } from '@ghsp/observability';
import {
  createDynamoClient,
  createS3Client,
  createKmsClient,
  createIdempotencyStore,
  createRawPayloadStore,
  createPgPool,
  createVault,
  withTenant,
  findTenantBySlackTeam,
} from '@ghsp/store';
import { createSqsClient, resolveQueueUrls, createQueueProducer, type SqsLike } from '@ghsp/queue';
import { createSlackClient } from '@ghsp/slack-client';
import { createGatewayServer } from './server.js';
import type { GatewayDeps } from './deps.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ service: config.SERVICE_NAME });

  const aws = {
    region: config.AWS_REGION,
    endpoint: config.AWS_ENDPOINT_URL,
    accessKeyId: config.AWS_ACCESS_KEY_ID,
    secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
  };

  if (!config.SLACK_SIGNING_SECRET || !config.GITHUB_WEBHOOK_SECRET) {
    throw new Error(
      'SLACK_SIGNING_SECRET and GITHUB_WEBHOOK_SECRET are required to run the gateway',
    );
  }

  const sqs = createSqsClient(aws);
  const urls = await resolveQueueUrls(sqs);
  const pool = createPgPool({ connectionString: config.DATABASE_URL });
  const vault = createVault({ kms: createKmsClient(aws), keyId: config.KMS_TOKEN_KEY_ID });

  // S1-1 modal fast path: resolve a workspace's bot token on demand (cached) and open modals.
  const botTokenCache = new Map<string, string>();
  const resolveBotToken = async (teamId: string): Promise<string | undefined> => {
    const cached = botTokenCache.get(teamId);
    if (cached) return cached;
    const tenant = await findTenantBySlackTeam(pool, teamId);
    if (!tenant) return undefined;
    const row = await withTenant(pool, tenant.tenant_id, (c) =>
      c
        .query<{
          bot_token_cipher: string;
        }>('SELECT bot_token_cipher FROM slack_installation WHERE tenant_id = $1 LIMIT 1', [
          tenant.tenant_id,
        ])
        .then((r) => r.rows[0]),
    );
    if (!row) return undefined;
    const token = await vault.decrypt(row.bot_token_cipher);
    botTokenCache.set(teamId, token);
    return token;
  };
  const openModal = (
    token: string,
    triggerId: string,
    view: Record<string, unknown>,
  ): Promise<void> => createSlackClient({ token, fetch: nodeFetch }).openModal(triggerId, view);

  const deps: GatewayDeps = {
    idempotency: createIdempotencyStore({
      client: createDynamoClient(aws),
      tableName: config.DDB_IDEMPOTENCY_TABLE,
    }),
    rawPayload: createRawPayloadStore({
      client: createS3Client(aws),
      bucket: config.S3_RAW_PAYLOAD_BUCKET,
    }),
    queue: createQueueProducer({ client: sqs as unknown as SqsLike, urls }),
    secrets: {
      slackSigningSecret: config.SLACK_SIGNING_SECRET,
      githubWebhookSecret: config.GITHUB_WEBHOOK_SECRET,
    },
    logger,
    metrics: createMetrics(),
    // Readiness: the queue must be reachable, or the gateway cannot do its one job (enqueue).
    health: createHealth({
      sqs: async () => {
        await resolveQueueUrls(sqs);
        return true;
      },
    }),
    resolveBotToken,
    openModal,
  };

  const port = Number(process.env['PORT'] ?? 8080);
  createGatewayServer(deps).listen(port, () => {
    logger.info({ port }, 'gateway listening');
  });
}

/** Node's global fetch, adapted to the Slack client's minimal fetch shape. */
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
