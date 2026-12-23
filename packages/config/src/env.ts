import { z } from 'zod';

/**
 * Typed environment loading (ARCHITECTURE §9 `packages/config`). `loadConfig` validates
 * on boot and fails fast with a readable error. Secrets are read from the environment
 * locally; the shape leaves room for a secrets manager later. Every variable is
 * documented in `.env.example`.
 */

export const NODE_ENVS = ['local', 'dev', 'staging', 'prod'] as const;

export const EnvSchema = z.object({
  NODE_ENV: z.enum(NODE_ENVS).default('local'),
  SERVICE_NAME: z.string().min(1).default('ghsp'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  // AWS / LocalStack
  AWS_REGION: z.string().min(1).default('us-east-1'),
  AWS_ENDPOINT_URL: z.string().url().optional(),
  AWS_ACCESS_KEY_ID: z.string().min(1).default('test'),
  AWS_SECRET_ACCESS_KEY: z.string().min(1).default('test'),

  // Data stores (required — local defaults live in .env.example / docker-compose)
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  // Object storage and key-value tables
  S3_RAW_PAYLOAD_BUCKET: z.string().min(1).default('ghsp-raw-payloads'),
  DDB_IDEMPOTENCY_TABLE: z.string().min(1).default('ghsp-idempotency'),
  DDB_THREAD_MAP_TABLE: z.string().min(1).default('ghsp-thread-map'),
  DDB_DELIVERY_STATE_TABLE: z.string().min(1).default('ghsp-delivery-state'),

  // Queue URLs (resolved from LocalStack/SQS at runtime; optional in phase 0)
  SQS_INTERACTIVE_URL: z.string().url().optional(),
  SQS_NOTIFICATION_URL: z.string().url().optional(),
  SQS_BULK_URL: z.string().url().optional(),

  // Slack app (per-environment; optional until install/ingestion phases)
  SLACK_SIGNING_SECRET: z.string().optional(),
  SLACK_CLIENT_ID: z.string().optional(),
  SLACK_CLIENT_SECRET: z.string().optional(),

  // GitHub app (per-environment; optional until install/ingestion phases)
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  GITHUB_OAUTH_CLIENT_ID: z.string().optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().optional(),

  // Install/admin service (admin-api; optional until install phase)
  PUBLIC_BASE_URL: z.string().url().optional(),
  STATE_SECRET: z.string().optional(),
  ADMIN_API_TOKEN: z.string().optional(),
  SLACK_INSTALL_SCOPES: z.string().default('commands,chat:write,links:read,links:write'),
  KMS_TOKEN_KEY_ID: z.string().min(1).default('alias/ghsp-tenant'),

  // Deploy approvals (phase 5): how long a gate waits before we expire it (hold + notice, D-11).
  DEPLOY_APPROVAL_WINDOW_SECONDS: z.coerce.number().int().positive().default(3600),

  // Scale and resilience tunables (phase 6). Safe local-first defaults; see docs/adr/0011.
  // Per-channel Slack posting: Slack paces chat.postMessage at ~1 msg/s/channel, so cap there.
  RL_CHANNEL_CAPACITY: z.coerce.number().positive().default(3),
  RL_CHANNEL_REFILL_PER_SEC: z.coerce.number().positive().default(1),
  // Per-tenant outbound Slack calls (burst + sustained), protecting the tenant's Slack rate limits.
  RL_TENANT_CAPACITY: z.coerce.number().positive().default(20),
  RL_TENANT_REFILL_PER_SEC: z.coerce.number().positive().default(10),
  // Per-tenant worker concurrency cap (fairness, S2-1) and the safety lease on a claimed slot.
  TENANT_CONCURRENCY_CAP: z.coerce.number().int().positive().default(8),
  TENANT_CONCURRENCY_LEASE_MS: z.coerce.number().int().positive().default(30_000),
  // Circuit breaker per downstream (Slack/GitHub): consecutive failures to open; cooldown to probe.
  BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(10_000),
  // Coalescing window: a burst of events for one resource converges to one message within this.
  COALESCE_WINDOW_MS: z.coerce.number().int().positive().default(2000),
  // Durable scheduler: enabled by default; tick cadence for runDue.
  SCHEDULER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  SCHEDULER_TICK_MS: z.coerce.number().int().positive().default(5000),

  // Operate (phase 7): optional ops HTTP port for the workers' health/readiness/metrics surface.
  // Unset = the worker does not start an ops server (fine for local single-process runs).
  OPS_PORT: z.coerce.number().int().positive().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

export type AppConfig = Readonly<Env> & {
  readonly isProd: boolean;
  readonly isLocal: boolean;
};

/** Secrets that must be present when running in production. */
const REQUIRED_IN_PROD = [
  'SLACK_SIGNING_SECRET',
  'GITHUB_WEBHOOK_SECRET',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
] as const satisfies readonly (keyof Env)[];

/** Validate the environment and return a frozen, typed config. Throws on any problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  const data = parsed.data;

  if (data.NODE_ENV === 'prod') {
    const missing = REQUIRED_IN_PROD.filter((key) => !data[key]);
    if (missing.length > 0) {
      throw new Error(`Missing required production secrets: ${missing.join(', ')}`);
    }
  }

  return Object.freeze({
    ...data,
    isProd: data.NODE_ENV === 'prod',
    isLocal: data.NODE_ENV === 'local',
  });
}
