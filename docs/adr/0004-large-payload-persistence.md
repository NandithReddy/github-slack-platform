# ADR 0004 — Large payload persistence (inline vs. S3), before ack

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 1 (ingestion and security)
- Resolves: REVIEW **S1-6**; ARCHITECTURE §9 (`payload_ref`)

## Context

GitHub webhook payloads can exceed SQS's 256 KB message limit (large PRs, pushes, check-suite
payloads). The envelope anticipates this with `payload_ref` (`inline` or `s3://…`). The durability
rule (ARCHITECTURE §3, "no loss after the webhook is acknowledged") means the payload must be
durable **before** the gateway returns `200` — writing it after ack risks loss if the process dies
between ack and persist.

## Decision

- **Inline threshold = 200 KB** (`INLINE_MAX_BYTES`), comfortably under SQS's 256 KB limit after
  envelope overhead and base64 expansion.
- **Small payload (≤ threshold):** carried inline in the SQS message body alongside the envelope;
  `payload_ref = "inline"`. The SQS enqueue is itself the durability boundary.
- **Large payload (> threshold):** uploaded to the S3 raw-payload bucket under a key derived from
  the delivery id, **before** enqueue; `payload_ref = "s3://<bucket>/<key>"`. The envelope (small)
  then enqueues with the reference.
- Order on the hot path: verify → (handshake?) → idempotency claim → **persist payload** → enqueue
  → `200`. Both persistence and enqueue precede the ack.
- Raw payloads are retained in S3 for 30 days (ARCHITECTURE §5) and encrypted at rest.

## Consequences

- The S3 write is on the hot path for large payloads only; phase 1 measures it against the
  < 500 ms ack budget and records the result in `docs/validation/phase-1.md`. If the S3 write
  threatens the budget, revisit (e.g. async with a durable spool), but default is persist-before-ack.
- `packages/store` exposes `offloadIfLarge(key, bytes)`; the threshold is configurable so it can be
  tuned from validation data.
