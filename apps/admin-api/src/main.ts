import { loadConfig } from '@ghsp/config';
import { createLogger, createMetrics, createHealth } from '@ghsp/observability';
import { createKmsClient, createVault, createPgPool, runMigrations } from '@ghsp/store';
import { createAdminServer } from './server.js';
import { createPgStore } from './store.js';
import {
  createSlackOAuthClient,
  createGitHubUserClient,
  createGitHubAppClient,
} from './oauth-clients.js';
import type { AdminDeps } from './deps.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ service: config.SERVICE_NAME });

  const missing = (
    [
      ['PUBLIC_BASE_URL', config.PUBLIC_BASE_URL],
      ['STATE_SECRET', config.STATE_SECRET],
      ['ADMIN_API_TOKEN', config.ADMIN_API_TOKEN],
      ['SLACK_CLIENT_ID', config.SLACK_CLIENT_ID],
      ['SLACK_CLIENT_SECRET', config.SLACK_CLIENT_SECRET],
      ['GITHUB_APP_ID', config.GITHUB_APP_ID],
      ['GITHUB_APP_SLUG', config.GITHUB_APP_SLUG],
      ['GITHUB_APP_PRIVATE_KEY', config.GITHUB_APP_PRIVATE_KEY],
      ['GITHUB_OAUTH_CLIENT_ID', config.GITHUB_OAUTH_CLIENT_ID],
      ['GITHUB_OAUTH_CLIENT_SECRET', config.GITHUB_OAUTH_CLIENT_SECRET],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) {
    throw new Error(`admin-api requires: ${missing.join(', ')}`);
  }

  const aws = {
    region: config.AWS_REGION,
    endpoint: config.AWS_ENDPOINT_URL,
    accessKeyId: config.AWS_ACCESS_KEY_ID,
    secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
  };

  const pool = createPgPool({ connectionString: config.DATABASE_URL });
  await runMigrations(pool);

  const publicBaseUrl = config.PUBLIC_BASE_URL as string;
  const store = createPgStore(pool);
  const metrics = createMetrics();
  const health = createHealth({ postgres: () => store.ping() });

  const deps: AdminDeps = {
    store,
    vault: createVault({ kms: createKmsClient(aws), keyId: config.KMS_TOKEN_KEY_ID }),
    slackOAuth: createSlackOAuthClient({
      clientId: config.SLACK_CLIENT_ID as string,
      clientSecret: config.SLACK_CLIENT_SECRET as string,
      redirectUri: `${publicBaseUrl}/slack/oauth/callback`,
    }),
    githubOAuth: createGitHubUserClient({
      clientId: config.GITHUB_OAUTH_CLIENT_ID as string,
      clientSecret: config.GITHUB_OAUTH_CLIENT_SECRET as string,
      redirectUri: `${publicBaseUrl}/github/connect/callback`,
    }),
    githubApp: createGitHubAppClient({
      appId: config.GITHUB_APP_ID as string,
      privateKeyPem: config.GITHUB_APP_PRIVATE_KEY as string,
    }),
    config: {
      stateSecret: config.STATE_SECRET as string,
      publicBaseUrl,
      slackClientId: config.SLACK_CLIENT_ID as string,
      slackInstallScopes: config.SLACK_INSTALL_SCOPES.split(',').map((s) => s.trim()),
      githubAppSlug: config.GITHUB_APP_SLUG as string,
      githubClientId: config.GITHUB_OAUTH_CLIENT_ID as string,
      adminToken: config.ADMIN_API_TOKEN as string,
    },
    logger,
    metrics,
    health,
  };

  const port = Number(process.env['PORT'] ?? 8081);
  createAdminServer(deps).listen(port, () => {
    logger.info({ port }, 'admin-api listening');
  });
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
