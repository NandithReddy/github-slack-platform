/**
 * On-call drill (phase 7, operate — ARCHITECTURE §11 "the on-call drill passes"). A scripted,
 * repeatable exercise against local infra (`make dev`) that proves the operator's recovery tools
 * actually work:
 *
 *   1. Readiness   — Redis and SQS are reachable. (Postgres readiness is covered by the admin-api
 *                    `/readyz` endpoint and the integration tests.)
 *   2. DLQ replay  — poison messages land in a DLQ and `replayDeadLetters` moves them back.
 *   3. Audit chain — the tamper-evident log verifies (via the admin-api `/admin/audit/verify`
 *                    endpoint) when ADMIN_URL + ADMIN_API_TOKEN + DRILL_TENANT_ID are provided;
 *                    otherwise covered by `audit-chain.int.test.ts`.
 *
 * The simulated Slack-outage drain is drill step 4 and is run separately with the phase-6 harness:
 *   node scripts/loadtest.ts --eps 500 --duration 10 --tenants 50 --channels 24 --consumers 24 \
 *     --outage --outage-start 3 --outage-seconds 4
 *
 * Exits non-zero if any step fails. Env: REDIS_URL, AWS_ENDPOINT_URL, AWS_REGION, and optionally
 * ADMIN_URL / ADMIN_API_TOKEN / DRILL_TENANT_ID (enables the audit-chain check).
 */
import { randomUUID } from 'node:crypto';
import {
  SQSClient,
  GetQueueUrlCommand,
  SendMessageCommand,
  ReceiveMessageCommand,
  PurgeQueueCommand,
} from '@aws-sdk/client-sqs';
import { replayDeadLetters } from '@ghsp/queue';
import { createRedisClient } from '@ghsp/redis';
import { createHealth } from '@ghsp/observability';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

async function main(): Promise<void> {
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
  const region = process.env.AWS_REGION ?? 'us-east-1';

  const sqs = new SQSClient({
    region,
    endpoint,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const redis = createRedisClient(redisUrl);
  const url = async (name: string): Promise<string> =>
    (await sqs.send(new GetQueueUrlCommand({ QueueName: name }))).QueueUrl as string;

  // --- Step 1: readiness ----------------------------------------------------------------------
  console.log('Step 1 — readiness');
  const health = createHealth({
    redis: async () => {
      await redis.get('__drill__');
      return true;
    },
    sqs: async () => {
      await url('ghsp-bulk');
      return true;
    },
  });
  const ready = await health.readiness();
  for (const [name, ok] of Object.entries(ready.checks)) check(`readiness: ${name}`, ok);

  // --- Step 2: DLQ replay ---------------------------------------------------------------------
  console.log('Step 2 — DLQ replay (poison recovery)');
  const sourceUrl = await url('ghsp-bulk');
  const dlqUrl = await url('ghsp-bulk-dlq');
  await sqs.send(new PurgeQueueCommand({ QueueUrl: sourceUrl })).catch(() => undefined);
  await sqs.send(new PurgeQueueCommand({ QueueUrl: dlqUrl })).catch(() => undefined);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of ids) {
    await sqs.send(new SendMessageCommand({ QueueUrl: dlqUrl, MessageBody: id }));
  }
  const { moved } = await replayDeadLetters(sqs, { priority: 'bulk', max: 100 });
  check('replay moved all poison messages', moved === ids.length, `moved=${moved}`);
  const drained = new Set<string>();
  for (let i = 0; i < 5 && drained.size < ids.length; i++) {
    const recv = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: sourceUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
      }),
    );
    for (const m of recv.Messages ?? []) if (m.Body) drained.add(m.Body);
  }
  check(
    'replayed messages reappear on the source queue',
    ids.every((id) => drained.has(id)),
  );

  // --- Step 3: audit chain (via admin-api) ----------------------------------------------------
  console.log('Step 3 — audit tamper-evidence');
  const adminUrl = process.env.ADMIN_URL;
  const adminToken = process.env.ADMIN_API_TOKEN;
  const tenantId = process.env.DRILL_TENANT_ID;
  if (adminUrl && adminToken && tenantId) {
    try {
      const res = await fetch(
        `${adminUrl}/admin/audit/verify?tenant_id=${encodeURIComponent(tenantId)}`,
        { headers: { authorization: `Bearer ${adminToken}` } },
      );
      const body = (await res.json()) as { ok?: boolean; count?: number };
      check(
        'audit chain verifies via admin-api',
        res.status === 200 && body.ok === true,
        `rows=${body.count ?? '?'}`,
      );
    } catch (err) {
      check('audit chain verifies via admin-api', false, String(err));
    }
  } else {
    console.log(
      '  … skipped (set ADMIN_URL, ADMIN_API_TOKEN, DRILL_TENANT_ID; also covered by audit-chain.int.test.ts)',
    );
  }

  await redis.quit();
  await sqs.destroy();

  console.log(`\n${failures === 0 ? 'DRILL PASSED' : `DRILL FAILED (${failures} check(s))`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
