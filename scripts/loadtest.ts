/**
 * Phase 6 load harness (acceptance §9; gate D-12 = full 500 eps locally).
 *
 * Drives synthetic GitHub notification events across many tenants/channels at a target rate against
 * the real phase-6 resilience path (Redis-backed per-channel + per-tenant token buckets, per-tenant
 * concurrency cap, a Slack circuit breaker) and real LocalStack SQS, posting to an in-process stub
 * Slack sink. Measures enqueue→post latency (p50/p95/p99) and asserts zero loss.
 *
 * `--outage` takes the sink down mid-run (503s) to prove events back up behind the breaker and
 * drain cleanly on recovery with no loss.
 *
 * Run (infra up via `make dev`), on Node 23+ which runs .ts directly:
 *   node scripts/loadtest.ts --eps 500 --duration 10 --tenants 30 --channels 20
 *   node scripts/loadtest.ts --eps 500 --duration 10 --outage --outage-start 3 --outage-seconds 3
 *
 * Env: REDIS_URL (default redis://localhost:6379), AWS_ENDPOINT_URL (default http://localhost:4566),
 * AWS_REGION (default us-east-1). Uses Redis + SQS only — no Postgres — so routing is synthetic.
 */
import http from 'node:http';
import {
  SQSClient,
  GetQueueUrlCommand,
  SendMessageBatchCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  PurgeQueueCommand,
} from '@aws-sdk/client-sqs';
import { createRedisClient } from '@ghsp/redis';
import {
  createRateLimiter,
  createCircuitBreaker,
  createBackpressureGate,
  createConcurrencyLimiter,
  Backpressure,
} from '@ghsp/resilience';

interface Args {
  eps: number;
  duration: number;
  tenants: number;
  channels: number;
  consumers: number;
  outage: boolean;
  outageStart: number;
  outageSeconds: number;
}

function parseArgs(argv: string[]): Args {
  const get = (name: string, dflt: number): number => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : dflt;
  };
  return {
    eps: get('eps', 500),
    duration: get('duration', 10),
    tenants: get('tenants', 30),
    channels: get('channels', 20),
    consumers: get('consumers', 16),
    outage: argv.includes('--outage'),
    outageStart: get('outage-start', 3),
    outageSeconds: get('outage-seconds', 3),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const endpoint = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
  const region = process.env.AWS_REGION ?? 'us-east-1';

  const total = args.eps * args.duration;
  const channelIds: string[] = [];
  for (let t = 0; t < args.tenants; t++) {
    for (let c = 0; c < args.channels; c++) channelIds.push(`T${t}:C${c}`);
  }
  const tenantOf = (channel: string): string => channel.split(':')[0] ?? 'T0';

  console.log(
    `load: ${args.eps} eps × ${args.duration}s = ${total} events; ` +
      `${args.tenants} tenants × ${args.channels} channels = ${channelIds.length} channels; ` +
      `${args.consumers} consumers${args.outage ? '; OUTAGE drill' : ''}`,
  );

  // --- stub Slack sink -------------------------------------------------------------------------
  let sinkDown = false;
  const postedAt = new Map<string, number>(); // event id → first successful post time
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (sinkDown) {
        res.writeHead(503).end('{"ok":false,"error":"outage"}');
        return;
      }
      try {
        const { id } = JSON.parse(body) as { id: string };
        if (!postedAt.has(id)) postedAt.set(id, Date.now());
      } catch {
        /* ignore */
      }
      res.writeHead(200).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const addr = server.address();
  const sinkUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/post`;

  // --- resilience path (real Redis) ------------------------------------------------------------
  // A unique prefix per run keeps Redis buckets/counters isolated from earlier runs (no reset).
  const runId = `lt:${Date.now()}`;
  const redis = createRedisClient(redisUrl);
  const breaker = createCircuitBreaker({
    failureThreshold: 5,
    cooldownMs: 2000,
    now: () => Date.now(),
  });
  const gate = createBackpressureGate({
    breaker,
    channelLimiter: createRateLimiter(redis, `${runId}:chan`),
    tenantLimiter: createRateLimiter(redis, `${runId}:tenant`),
    channelBucket: { capacity: 3, refillPerSec: 1 },
    tenantBucket: { capacity: 40, refillPerSec: 20 },
    openRetrySeconds: 2,
  });
  const concurrency = createConcurrencyLimiter(redis, {
    cap: 8,
    leaseMs: 30_000,
    prefix: `${runId}:conc`,
  });

  // --- SQS -------------------------------------------------------------------------------------
  const sqs = new SQSClient({
    region,
    endpoint,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const queueUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: 'ghsp-notification' })))
    .QueueUrl as string;
  await sqs.send(new PurgeQueueCommand({ QueueUrl: queueUrl })).catch(() => undefined);

  const enqueuedAt = new Map<string, number>();
  let enqueued = 0;

  // --- consumers ------------------------------------------------------------------------------
  let running = true;
  const deliver = async (channel: string, id: string): Promise<void> => {
    await gate.check(tenantOf(channel), channel); // throws Backpressure
    const res = await fetch(sinkUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, channel }),
    });
    if (!res.ok) {
      gate.recordFailure();
      throw new Error(`sink ${res.status}`);
    }
    gate.recordSuccess();
  };

  const consumer = async (): Promise<void> => {
    while (running) {
      const recv = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 1,
        }),
      );
      for (const m of recv.Messages ?? []) {
        if (!m.Body || !m.ReceiptHandle) continue;
        const { id, channel } = JSON.parse(m.Body) as { id: string; channel: string };
        const tenant = tenantOf(channel);
        const requeue = async (secs: number): Promise<void> => {
          await sqs.send(
            new ChangeMessageVisibilityCommand({
              QueueUrl: queueUrl,
              ReceiptHandle: m.ReceiptHandle,
              VisibilityTimeout: Math.max(1, Math.min(900, Math.ceil(secs))),
            }),
          );
        };
        if (!(await concurrency.acquire(tenant))) {
          await requeue(1);
          continue;
        }
        try {
          await deliver(channel, id);
          await sqs.send(
            new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }),
          );
        } catch (err) {
          await requeue(err instanceof Backpressure ? err.retryAfterSeconds : 1);
        } finally {
          await concurrency.release(tenant);
        }
      }
    }
  };
  const consumers = Array.from({ length: args.consumers }, () => consumer());

  // --- producer (paced, batched) ---------------------------------------------------------------
  const outageTimer = args.outage
    ? setTimeout(() => {
        sinkDown = true;
        console.log(`  [outage] sink DOWN at +${args.outageStart}s for ${args.outageSeconds}s`);
        setTimeout(() => {
          sinkDown = false;
          console.log('  [outage] sink UP; draining…');
        }, args.outageSeconds * 1000);
      }, args.outageStart * 1000)
    : undefined;

  const startedAt = Date.now();
  let seq = 0;
  for (let tick = 0; tick < args.duration * 10; tick++) {
    const target = startedAt + tick * 100;
    const now = Date.now();
    if (target > now) await new Promise((r) => setTimeout(r, target - now));
    const perTick = Math.round(args.eps / 10);
    for (let i = 0; i < perTick; i += 10) {
      const entries = [];
      for (let j = 0; j < 10 && i + j < perTick; j++) {
        const id = `e${seq++}`;
        const channel = channelIds[Math.floor(Math.random() * channelIds.length)] ?? 'T0:C0';
        enqueuedAt.set(id, Date.now());
        entries.push({ Id: String(j), MessageBody: JSON.stringify({ id, channel }) });
      }
      await sqs.send(new SendMessageBatchCommand({ QueueUrl: queueUrl, Entries: entries }));
      enqueued += entries.length;
    }
  }
  console.log(
    `enqueued ${enqueued} events in ${((Date.now() - startedAt) / 1000).toFixed(1)}s; draining…`,
  );

  // --- drain -----------------------------------------------------------------------------------
  const drainDeadline = Date.now() + 120_000;
  while (postedAt.size < enqueued && Date.now() < drainDeadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  running = false;
  await Promise.all(consumers);
  if (outageTimer) clearTimeout(outageTimer);
  server.close();
  await redis.quit();
  await sqs.destroy();

  // --- report ----------------------------------------------------------------------------------
  const latencies: number[] = [];
  for (const [id, at] of postedAt) {
    const enq = enqueuedAt.get(id);
    if (enq !== undefined) latencies.push(at - enq);
  }
  latencies.sort((a, b) => a - b);
  const posted = postedAt.size;
  const loss = enqueued - posted;
  console.log('\n=== results ===');
  console.log(`enqueued:  ${enqueued}`);
  console.log(`delivered: ${posted}`);
  console.log(`loss:      ${loss}  ${loss === 0 ? '✓ zero loss' : '✗ LOSS'}`);
  console.log(
    `p50: ${percentile(latencies, 50)}ms  p95: ${percentile(latencies, 95)}ms  p99: ${percentile(latencies, 99)}ms`,
  );
  console.log(`breaker: ${breaker.state()}`);
  process.exit(loss === 0 ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
