# Phase 6 plan — Scale and resilience

Status: **DONE (2026-12-22).** Built tests-first; validated in docs/validation/phase-6.md; decisions
recorded in ADR 0011 and THREAT-MODEL phase 6. The 500 eps load test and outage drain both pass
(zero loss; p95 under 3 s at realistic channel fan-out). Depends on phases 0–5. Gate decisions:
**D-12 = full 500 eps locally** (load test drives 500 eps against Docker + LocalStack; validation
reports measured p95 and names the local bottleneck honestly), **O-7 = N/A** (standard queues +
state reconciliation, not FIFO — S1-3/ADR 0007), **S2-1 fairness mechanism = per-tenant worker
concurrency cap (Redis claim-and-bound) + per-tenant outbound token bucket**. Full breadth this
phase.

## Acceptance test (from ARCHITECTURE §11, phase 6)

> **Done when:** the load test at 500 eps shows p95 delivery under 3 seconds with no loss, and a
> simulated Slack outage drains cleanly afterward.

Concretely, phase 6 is done when automated tests (and one scripted load run) prove:

1. **Per-channel pacing.** Slack posts are paced to ≤ ~1/s/channel by a Redis token bucket; an event
   that cannot get a token is **requeued with a delay**, never dropped.
2. **Per-tenant outbound limit.** A per-tenant/per-method token bucket caps Slack calls; our bucket
   and Slack's `Retry-After` both back the worker off.
3. **Coalescing.** A burst of events for one resource converges to **one** current message (state
   version + a short dedupe window), not N edits.
4. **Per-tenant fairness (S2-1).** A worker enforces a per-tenant **concurrency cap** (Redis
   claim-and-bound); one tenant's flood is requeued and cannot starve another tenant's processing.
5. **Circuit breakers.** Repeated Slack/GitHub failures **open** a per-downstream breaker; while
   open, work is requeued (backs up in the queue) instead of hammering the API; it **half-opens**
   after a cooldown and **closes** on a success.
6. **DLQ replay.** An admin tool moves messages from a priority's dead-letter queue back to its
   source queue (bounded), for poison-message recovery.
7. **Durable scheduler.** Scheduled jobs (deploy-approval expiry; GitHub delivery-recovery seam) run
   on a single instance via a Postgres advisory **leader lock**, replacing the in-worker
   `setInterval` sweep from phase 5.
8. **Redis-backed unfurl cache.** The phase-5 `CacheStore` is backed by Redis (multi-instance
   de-duplication).
9. **Load test + outage drain.** A harness drives 500 eps locally and reports p95 + zero loss; a
   simulated Slack outage (breaker open / sink down) backs events up and **drains cleanly** on
   recovery with **no loss**.

## Scope (only this)

- **`packages/redis`** (new) — a thin `RedisLike` interface + `createRedisClient(url)` (pinned
  `ioredis`) + an in-memory `createFakeRedis()` for unit tests. Finally wires `REDIS_URL`.
- **`packages/resilience`** (new) — the mechanisms, all injected and tested:
  - `tokenBucket` — a **pure** refill/consume function (unit-tested math) + a Redis Lua script for
    atomic multi-instance limiting (`createRateLimiter`); integration-tested on real Redis.
  - `circuitBreaker` — an **in-process** closed/open/half-open state machine (injected clock).
  - `concurrencyLimiter` — per-tenant claim-and-bound (`acquire`/`release`) over Redis
    `INCR`/`EXPIRE`/`DECR` (fairness, S2-1).
  - `coalescer` — best-effort per-resource dedupe window (version compare) over Redis.
  - `scheduler` — `register(job, intervalMs)` + `runDue(now)`, gated by an injected leader lock
    (Postgres `pg_try_advisory_lock`).
- **`packages/queue`** — `replayDeadLetters(sqs, { priority, max })` + a small CLI entry.
- **`packages/store`** — a `leaderLock` helper over `pg_try_advisory_lock` for the scheduler.
- **`packages/config`** — tunables: per-channel + per-tenant bucket sizes/refill, tenant concurrency
  cap, breaker threshold/cooldown, coalesce window, scheduler enable.
- **Workers** — inject a **backpressure gate** into the Slack-posting path (circuit + per-channel +
  per-tenant buckets) that raises a `Backpressure{retryAfterSeconds}` handled exactly like the
  existing Slack-429 requeue; wrap message dispatch with the per-tenant concurrency claim; swap the
  unfurl cache to Redis; move the approval-expiry sweep into the scheduler.
- **`scripts/loadtest.ts`** — enqueue synthetic GitHub events across tenants at a target eps against
  a stub Slack sink; measure enqueue→post latency (p50/p95/p99) and assert zero loss; an
  `--outage` mode pauses the sink mid-run to prove a clean drain on resume.

## Interfaces (sketch)

```ts
// redis
interface RedisLike { get; set; del; incr; decr; expire; pexpire; pttl; eval; }
createRedisClient(url): RedisLike
createFakeRedis(): RedisLike            // in-memory; no eval (Lua tested via integration)

// resilience
computeTokenBucket(state, nowMs, { capacity, refillPerSec, cost }): { allowed, state, retryAfterMs }
createRateLimiter(redis, prefix): { acquire(key, opts): Promise<{ ok; retryAfterMs }> }
createCircuitBreaker({ failureThreshold, cooldownMs, now }): {
  canRequest(): boolean; onSuccess(): void; onFailure(): void; state(): 'closed'|'open'|'half_open'
}
createConcurrencyLimiter(redis, { cap, leaseMs }): { acquire(tenantId): Promise<boolean>; release(tenantId): Promise<void> }
createCoalescer(redis, { windowMs }): { shouldRender(key, version): Promise<boolean> }
createScheduler({ leaderLock, now, logger }): { register(name, intervalMs, fn); runDue(nowMs); start(); stop() }

// queue
replayDeadLetters(sqs, { priority, max }): Promise<{ moved: number }>

// store
withLeaderLock(pool, key, fn)   // pg_try_advisory_lock; runs fn only if the lock is held
```

## Tasks (tests-first per unit)

1. **redis**: `RedisLike`, `createFakeRedis`, `createRedisClient` (ioredis). Fake unit-tested.
2. **resilience/tokenBucket**: pure `computeTokenBucket` (unit) + `createRateLimiter` Lua
   (integration, REDIS_URL).
3. **resilience/circuitBreaker**: pure state machine (unit).
4. **resilience/concurrencyLimiter**: over fake Redis (unit) + integration.
5. **resilience/coalescer**: over fake Redis (unit).
6. **store/leaderLock** + **resilience/scheduler**: scheduler `runDue` with a fake lock (unit);
   `withLeaderLock` integration (DATABASE_URL).
7. **queue/replayDeadLetters**: against LocalStack (integration) + a unit over a fake SQS.
8. **config**: tunables with safe defaults.
9. **workers**: backpressure gate (circuit + buckets) on the Slack path; per-tenant concurrency claim
   on dispatch; Redis unfurl cache; scheduler-run approval expiry. Unit tests over fakes.
10. **scripts/loadtest.ts**: harness; documented 500 eps run + outage drain.
11. **Docs**: ADR 0011; THREAT-MODEL phase 6; validation/phase-6 (with measured numbers); reflect in
    ARCHITECTURE §7; mark this plan DONE.

## Testing

- **Unit (CI, no cloud):** token-bucket math; breaker transitions; concurrency claim/release and cap;
  coalesce window; scheduler `runDue` + leader-lock gating (fake); DLQ replay over a fake SQS;
  worker backpressure requeue + fairness requeue over fakes.
- **Integration (local, gated):** rate-limiter Lua + concurrency on real **Redis**; `withLeaderLock`
  on real **Postgres**; `replayDeadLetters` on **LocalStack** SQS.
- **Load (scripted, local):** 500 eps burst → p50/p95/p99 + loss count; `--outage` drain.

## Risks / watch-items

- **Local load-test fidelity (D-12):** LocalStack + one laptop may bottleneck on the rig, not the
  design; validation states the measured p95 and names the limiting factor honestly.
- **Rate-limit correctness** needs atomicity → Redis Lua for the token bucket; the pure reference and
  the Lua must agree (both tested).
- **Fairness vs. throughput:** a too-low per-tenant cap throttles a lone tenant; default sized so a
  single tenant still uses most of a worker, but N tenants share fairly.
- **Breaker + requeue interplay:** an open breaker must requeue with a bounded delay so recovery is
  prompt once half-open succeeds; avoid thundering-herd on close (half-open admits one trial).
- **Scheduler leadership:** advisory lock is per-connection; the scheduler must hold one connection
  for its lifetime and re-acquire on reconnect.

## ADRs this phase will add

- `0011-scale-and-resilience.md` (standard-queue fairness mechanism, rate-limit + coalescing model,
  circuit breakers, DLQ replay, durable scheduler, Redis usage).

## STOP

Gates confirmed: D-12 = full 500 eps locally, O-7 resolved (N/A, standard queues), S2-1 mechanism =
per-tenant concurrency cap + token bucket. Proceeding to build tests-first against this plan.
