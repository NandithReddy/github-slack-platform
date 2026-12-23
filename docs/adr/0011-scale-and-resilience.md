# ADR 0011 — Scale and resilience

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 6 (scale and resilience)
- Resolves: D-12 (local load-test fidelity), RESEARCH **O-7** (ordering/FIFO — N/A); REVIEW **S1-3**
  (standard queues + reconciliation), **S2-1** (per-tenant fairness); ARCHITECTURE §7

## Context

Phase 6 is the "scale and resilience" gate: ARCHITECTURE §11 requires that a 500 eps load test shows
**p95 delivery under 3 s with no loss** and that a **simulated Slack outage drains cleanly**. The
design already uses three priority SQS queues (ADR 0003) and one consumer per queue (ADR 0009). What
was missing: downstream pacing (Slack's per-channel ~1 msg/s and per-workspace method limits), a way
to keep one noisy tenant from starving others on a shared worker, protection against hammering a
failing downstream, poison-message recovery, and a single-owner scheduler to replace the phase-5
per-instance `setInterval` sweep.

## Decision

### Standard queues, not FIFO (O-7, S1-3)

We keep **standard** SQS queues. Ordering is reconciled from **state version**, not transport order:
every rendered message is guarded by a monotonic `state_version` (thread-map `tryAdvanceVersion`,
phase 3), so an out-of-order or duplicated delivery cannot regress a Slack message. FIFO's
throughput ceiling and per-group serialization would cost more than they buy. **O-7 is therefore
N/A** — no named ordering invariant requires FIFO.

### Rate limiting — token buckets in Redis (§1, §2)

A **pure** `computeTokenBucket` reference (unit-tested math) defines refill/consume; a **Redis Lua**
`createRateLimiter` runs the same math atomically so many worker instances share one bucket per key.
Two layers gate every Slack post:

- **per-channel** (`capacity 3`, `1/s` refill) — matches Slack's ~1 msg/s/channel;
- **per-tenant** (`capacity 20`, `10/s` refill) — caps a workspace's total outbound calls.

A denied token does not drop the event: it **requeues** with the bucket's retry delay via SQS
visibility timeout — the same mechanism that already handles a Slack `429`.

### Per-tenant fairness — concurrency cap (S2-1)

`createConcurrencyLimiter` claims a **per-tenant slot** (Redis `INCR`, bounded by a cap, with a
safety lease so a crashed worker's slots are reclaimed) before a worker dispatches a message. At the
cap, the message is requeued with a short delay. One tenant's flood therefore **backs up in the
queue** instead of monopolizing the worker pool — fairness without a per-tenant queue.

### Circuit breakers (§5)

An **in-process** per-downstream breaker (Slack, GitHub) opens after N consecutive failures; while
open the backpressure gate refuses admission (work requeues, backing up in the queue rather than
hammering the API), half-opens after a cooldown admitting **one** probe, and closes on success. A
Slack `429` is **throttling, not an outage**, so it requeues without tripping the breaker.

### Backpressure gate

The three controls sit behind one `createBackpressureGate` injected into the Slack-posting path.
`check(tenant, channel)` throws `Backpressure{retryAfterSeconds}`, handled exactly like a Slack 429.
It is applied on the **notification** posting path (`worker-notify`), the high-volume path the load
test exercises; the **interactive** path (`worker-actions`) stays low-latency and is not gated, to
keep slash-command/interaction responses prompt.

### Coalescing (§3)

`createCoalescer` records the last rendered `state_version` per resource in Redis with a short window
TTL; a stale or duplicate version within the window is suppressed, so a burst of redeliveries for one
resource converges to the current message instead of N edits. Best-effort and multi-instance; the
per-channel version guard remains the correctness backstop.

### DLQ replay (§6)

`replayDeadLetters(sqs, { priority, max })` (+ a `replay-cli`) moves messages from a priority's DLQ
back to its source queue, **send-before-delete** (at-least-once, consistent with S1-3) and bounded by
`max` so a run cannot loop on a message that keeps failing.

### Durable scheduler (§7)

`createScheduler` runs registered jobs gated by a Postgres advisory **leader lock**
(`withLeaderLock` → `pg_try_advisory_lock`), taken per tick: only the lock holder runs due jobs.
This replaces the phase-5 per-instance `setInterval` deploy-approval sweep, so the sweep runs **once**
across instances. The lock is taken and released each tick, so reconnect handling stays trivial.

### Redis-backed unfurl cache (§8)

The phase-5 `CacheStore` is now backed by Redis (`get`/`set` with TTL), giving multi-instance
de-duplication of unfurl lookups behind the same interface the in-memory cache satisfied.

### New packages

- `@ghsp/redis` — a thin `RedisLike` surface over pinned `ioredis`, plus an in-memory
  `createFakeRedis` for unit tests (no `eval`; Lua is integration-tested).
- `@ghsp/resilience` — token bucket, circuit breaker, concurrency limiter, coalescer, scheduler and
  the backpressure gate, all injected and tested.

## Consequences

- **Throughput is governed by per-channel pacing by design.** Aggregate throughput scales with the
  number of active channels (≈ `channels × refillPerSec`). This is the intended Slack-friendly
  behavior, not a defect; the load-test numbers (docs/validation/phase-6.md) show it.
- **At-least-once remains the contract**; coalescing and the version guard make duplicates
  idempotent at the Slack message, and DLQ replay is send-before-delete.
- **Local load-test fidelity (D-12).** The 500 eps run is driven against the real resilience path
  (real Redis buckets/concurrency/breaker) and real LocalStack SQS, with an in-process stub Slack
  sink. The measured p95 and the limiting factor are reported honestly in validation; the §1 targets
  are kept as the production goal.
- **Interactive path ungated.** If the interactive queue later needs the same protection, the gate
  is already reusable; the choice to leave it ungated is revisitable.

## Alternatives considered

- **FIFO queues** for ordering — rejected (O-7 N/A; state-version reconciliation already holds).
- **Per-tenant queues** for fairness — heavier than a concurrency cap and multiplies queues per
  tenant; rejected in favor of the Redis claim-and-bound cap (S2-1).
- **Distributed circuit breaker** (shared state in Redis) — unnecessary; a per-instance breaker plus
  a shared token bucket already prevents hammering, and avoids a Redis round-trip on every call.
