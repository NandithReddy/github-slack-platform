import { loadConfig } from '@ghsp/config';
import { createLogger } from '@ghsp/observability';
import {
  createDynamoClient,
  createS3Client,
  createIdempotencyStore,
  createRawPayloadStore,
} from '@ghsp/store';
import { createSqsClient, resolveQueueUrls, createQueueProducer, type SqsLike } from '@ghsp/queue';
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
  };

  const port = Number(process.env['PORT'] ?? 8080);
  createGatewayServer(deps).listen(port, () => {
    logger.info({ port }, 'gateway listening');
  });
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
