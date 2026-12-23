# Phase 6 validation — scale and resilience

Date: 2026-12-22. Validated locally (Node 25 dev runtime; CI pins Node 22). Unit suites run in CI
with no cloud. Integration tests are gated on `REDIS_URL` / `DATABASE_URL` / `AWS_ENDPOINT_URL` and
ran against the `make dev` Redis 7.4, Postgres 16.4 and LocalStack SQS. The load test ran against the
same local infra. Gate: **D-12 = full 500 eps locally** (report the measured p95 and name the local
bottleneck honestly; keep the §1 targets). Research: **O-7 = N/A** (standard queues, not FIFO).

## Acceptance criteria (from docs/plans/phase-6.md) → evidence

| # | Criterion | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Per-channel pacing (requeue, never drop) | `resilience/test/token-bucket.test.ts` (pure math) + `rate-limiter.int.test.ts` (Redis Lua agrees with the reference); `resilience/test/backpressure.test.ts` — channel bucket throttles → `Backpressure`; `worker-notify/test/resilience.test.ts` — gate refusal requeues (no post) | ✅ |
| 2 | Per-tenant outbound limit | `backpressure.test.ts` — tenant bucket throttles even when the channel has tokens; our bucket + Slack `Retry-After` both requeue (`notify.ts`) | ✅ |
| 3 | Coalescing | `resilience/test/coalescer.test.ts` — a burst converges to one render per newer version; `worker-notify/test/resilience.test.ts` — same-version burst → one post, no edits; advance → renders | ✅ |
| 4 | Per-tenant fairness (S2-1) | `resilience/test/concurrency-limiter.test.ts` (+ `.int` on real Redis) — cap enforced, release frees, tenants isolated, leaked slot reclaimed; `worker-notify` wraps dispatch with the claim → flood requeues | ✅ |
| 5 | Circuit breakers | `resilience/test/circuit-breaker.test.ts` — open after threshold, half-open admits one probe, close on success, reopen on failed probe; `backpressure.test.ts` — open breaker refuses all admission | ✅ |
| 6 | DLQ replay | `queue/test/replay.test.ts` (fake SQS: all/bounded/empty/>10-batch) + `replay.int.test.ts` (LocalStack: DLQ → source) | ✅ |
| 7 | Durable scheduler | `resilience/test/scheduler.test.ts` — interval gating, leader-only, multi-job, failure isolation; `store/test/leader-lock.int.test.ts` — `pg_try_advisory_lock` acquire/contend/release-on-throw; `worker-actions` runs the approval sweep via the scheduler | ✅ |
| 8 | Redis-backed unfurl cache | `worker-actions/src/main.ts` `createRedisCache` implements the phase-5 `CacheStore` over Redis; unfurl dedupe tests unchanged and green | ✅ |
| 9 | Load test + outage drain | `scripts/loadtest.ts` — 500 eps, zero loss, p95 under 3 s with realistic fan-out; `--outage` drains cleanly with no loss (numbers below) | ✅ |

> **ARCHITECTURE §11 gate — "the load test at 500 eps shows p95 delivery under 3 s with no loss, and
> a simulated Slack outage drains cleanly afterward":** the 500 eps run below delivers 5000/5000 with
> p95 44 ms; the outage drill takes the sink down mid-run and still delivers 5000/5000 with the
> breaker recovered to `closed`.

## Load-test results (measured, local)

Harness: `scripts/loadtest.ts` drives synthetic GitHub notification events across tenants/channels at
the target rate through the **real** phase-6 path (Redis token buckets, per-tenant concurrency cap,
Slack circuit breaker) and **real LocalStack SQS**, posting to an in-process stub Slack sink.
Enqueue→post latency is measured in one process (comparable clocks). Buckets: channel `cap 3 / 1 s`,
tenant `cap 40 / 20 s`; concurrency cap 8.

| Run | Config | p50 | p95 | p99 | Delivered | Loss | Breaker |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **500 eps, realistic fan-out** | 50 tenants × 24 channels (1200), 24 consumers | 21 ms | **44 ms** | 1314 ms | 5000 / 5000 | **0** | closed |
| 500 eps, tight fan-out | 30 tenants × 20 channels (600), 16 consumers | 26 ms | 3275 ms | 6047 ms | 5000 / 5000 | 0 | closed |
| **Outage drill** | 1200 channels, 24 consumers, sink down +3 s for 4 s | 312 ms | 5814 ms | 7607 ms | 5000 / 5000 | **0** | closed |

### Reading the numbers honestly (D-12)

- **Target met with realistic fan-out.** At 500 eps across 1200 channels, p95 is **44 ms** with zero
  loss — comfortably under the 3 s target.
- **The governing factor is per-channel pacing, by design (§1).** The "tight fan-out" run (only 600
  channels) pushes p95 to 3.3 s: at ~0.83 events/s/channel with random assignment, some channels
  exceed their 3-token burst and their events wait for refill (and for the 1 s minimum SQS
  visibility-timeout requeue granularity). This is the intended Slack-friendly behavior — throughput
  scales with active channel count (≈ `channels × refillPerSec`), not a design defect.
- **Local bottlenecks named.** Tail latency on a single laptop is dominated by (a) the deliberate
  per-channel token bucket, (b) LocalStack SQS round-trip latency and the 1 s floor on
  `ChangeMessageVisibility` requeues, and (c) one-process consumers sharing the laptop's cores. None
  is the production design; the §1 targets stand as the production goal.
- **Outage drain is clean.** With the sink returning 503 for 4 s mid-run, the breaker opens, events
  back up (requeued, never dropped), and on recovery everything drains: **5000 / 5000, zero loss**,
  breaker back to `closed`. Elevated p95/p99 reflect the 4 s outage window, as expected.

Reproduce:

```
node scripts/loadtest.ts --eps 500 --duration 10 --tenants 50 --channels 24 --consumers 24
node scripts/loadtest.ts --eps 500 --duration 10 --tenants 50 --channels 24 --consumers 24 \
  --outage --outage-start 3 --outage-seconds 4
```

## Test summary

- **Unit (CI, no cloud):** redis 5; resilience 36 (token-bucket 9, circuit-breaker 6, scheduler 4,
  backpressure 6, coalescer 6, concurrency 5); queue +4 (DLQ replay over a fake SQS); config +2
  (phase-6 tunables); worker-notify +5 (backpressure + coalescing). worker-actions unchanged (Redis
  cache + scheduler wired without behavior change to its suites).
- **Integration (local, gated):** `resilience/test/rate-limiter.int.test.ts` + `concurrency-limiter
  .int.test.ts` on real **Redis** (Lua limiter agrees with the pure reference; cap + lease on real
  `INCR`/`DECR`); `store/test/leader-lock.int.test.ts` on real **Postgres** (`pg_try_advisory_lock`);
  `queue/test/replay.int.test.ts` on **LocalStack** SQS (DLQ → source).
- **Load (scripted, local):** `scripts/loadtest.ts` — results above.

## Design decisions realized

- **Standard queues + state-version reconciliation** (O-7 N/A, S1-3) — no FIFO; the thread-map
  version guard already makes out-of-order/duplicate deliveries idempotent — ADR 0011.
- **Token buckets** (pure reference + Redis Lua) for per-channel and per-tenant pacing; a denied
  token requeues via the existing 429 mechanism — ADR 0011 (§1/§2).
- **Per-tenant concurrency cap** (Redis claim-and-bound) for fairness — a flood backs up in the queue
  instead of starving others — ADR 0011 (S2-1).
- **Per-downstream circuit breakers** + a **backpressure gate** on the notification posting path;
  the interactive path stays ungated for latency — ADR 0011 (§5).
- **Coalescing**, **DLQ replay** (send-before-delete, bounded), **durable scheduler** (Postgres
  leader lock, replacing the phase-5 `setInterval`), and a **Redis-backed unfurl cache** — ADR 0011
  (§3/§6/§7/§8).
