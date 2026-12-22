# Phase 1 plan — Ingestion and security

Status: **COMPLETE (2026-12-22).** Approved and built; acceptance met — see
`docs/validation/phase-1.md`. ADRs 0003, 0004 added; RESEARCH O-3/O-6 confirmed.
Depends on: phase 0 packages (`core`, `config`, `observability`). Incorporates REVIEW S1-1, S1-2,
S1-3, S1-6, S2-7 and RESEARCH §1–§7.

## Acceptance test (from ARCHITECTURE §11, phase 1)
> **Done when:** a signed webhook is acknowledged in under 500 ms and duplicates are dropped;
> forged requests are rejected (tests prove both).

Concretely, phase 1 is done when automated tests prove:
1. A validly **Slack-signed** request and a validly **GitHub-signed** webhook are accepted and
   acknowledged **< 500 ms** (measured in-process, excluding cold start).
2. A **forged/bad-signature** request (both platforms) is rejected with no enqueue and no state
   change.
3. A request with an **expired timestamp** (Slack, > 5 min) is rejected.
4. A **duplicate** delivery (same GitHub `X-GitHub-Delivery` / Slack `event_id`) is dropped: the
   second call returns `200` but enqueues nothing (idempotency conditional-put proven).
5. The resulting **event envelope** is well-formed, carries a `request_id`, and lands on the
   correct priority queue.
6. Slack **`url_verification` challenge** and GitHub **`ping`** are handled correctly (S2-7).

## Scope (only this)
- The `gateway` app: HTTP endpoints from ARCHITECTURE §9 for Slack and GitHub ingestion.
- Signature verification (raw-body, constant-time) for both platforms (RESEARCH §1, §5).
- Idempotency via conditional put on `idempotency` (DynamoDB/LocalStack) keyed by delivery id.
- Envelope construction and **enqueue** to the correct SQS priority queue (`packages/queue`).
- Raw-payload persistence decision for large bodies (REVIEW S1-6).
- Slack/GitHub lifecycle handshakes: `url_verification`, GitHub `ping` (S2-7).
- `packages/queue` (SQS producer, and a thin consumer abstraction stub for later) and
  `packages/store` (DynamoDB idempotency access + S3 payload offload), both tenant-scope-ready.
- Start `docs/THREAT-MODEL.md` (per the brief, phase 1).

**Explicitly NOT in phase 1:** tenant resolution beyond a stub, OAuth/install flows (phase 2),
any worker processing, any outbound Slack/GitHub calls except the two handshakes, modals, RLS.

## Design decisions baked in (from REVIEW/RESEARCH)
- **S1-3:** choose **standard** SQS queues for the notification/bulk paths by default; reserve
  FIFO for a named ordering invariant. Document the queue→type mapping in `packages/queue`.
  (Final call at phase 6; phase 1 just must not hard-code FIFO assumptions.)
- **S1-6:** persist the raw body to durable storage (S3 for large, inline for small) **before**
  returning `200`; measure against the 500 ms budget and record the size threshold.
- **S2-7:** handle `url_verification` (echo `challenge`) and GitHub `ping` as first-class, before
  any signature-gated enqueue logic for real events.
- **S1-1 (contract only):** reserve a **synchronous fast path** in the gateway router for
  Slack interactions that must open a modal — implemented in phase 4, but the router shape must
  allow a sync Slack call before enqueue. No modal logic yet.
- Tokens/secrets: never logged (observability redaction from phase 0); signing secrets loaded via
  `config` per environment (ARCHITECTURE §10 separate apps per env).

## Tasks, in order
1. **`packages/queue`:** SQS producer (`enqueue(queue, envelope)`), queue-name resolution by
   priority, and a typed error for enqueue failure. Consumer interface defined but not driven.
2. **`packages/store`:** `idempotency.putIfAbsent(deliveryId, meta): boolean` (DynamoDB
   conditional `attribute_not_exists`, TTL 7 days) and `rawPayload.put(key, bytes)` →
   `payload_ref` (S3). Tenant-scope parameter threaded through even though phase 1 uses a stub
   tenant.
3. **Signature verifiers** in `gateway`: `verifySlack(rawBody, headers, signingSecret)` and
   `verifyGitHub(rawBody, headers, webhookSecret)` — constant-time, raw-body, timestamp window
   for Slack. Unit tests use RESEARCH §5 test vector and Slack's documented scheme.
4. **Raw-body middleware:** capture bytes before any JSON/form parsing (critical — RESEARCH §1/§5);
   enforce size cap and content-type allow-list at the edge (ARCHITECTURE §6).
5. **Gateway router + handlers:**
   - `POST /github/webhook` → verify → handle `ping` → idempotency put → build envelope →
     persist payload → enqueue → `200`.
   - `POST /slack/events` → verify → handle `url_verification` → idempotency (`event_id`) →
     envelope → enqueue → `200`.
   - `POST /slack/commands`, `POST /slack/interactions` → verify → ack `200` fast (+ reserve the
     modal sync fast-path seam) → enqueue.
   - Enqueue-failure path returns non-200 so the sender retries (S3-7).
6. **Latency guard:** a timing wrapper that records ack duration; a test asserting < 500 ms on the
   happy path.
7. **`docs/THREAT-MODEL.md`:** STRIDE-style first pass focused on the ingestion edge (spoofed
   webhooks, replay, oversized bodies, enqueue DoS, secret handling, idempotency bypass).

## Files to create (illustrative)
```
apps/gateway/{package.json,tsconfig.json,src/{index.ts,server.ts,router.ts,raw-body.ts,
  verify/{slack.ts,github.ts},handlers/{github-webhook.ts,slack-events.ts,slack-commands.ts,
  slack-interactions.ts},enqueue.ts,latency.ts},
  test/{verify-slack.test.ts,verify-github.test.ts,idempotency.test.ts,
  github-webhook.test.ts,slack-events.test.ts,latency.test.ts},
  fixtures/{github/*.json,slack/*.json}}
packages/queue/{package.json,tsconfig.json,src/{index.ts,producer.ts,names.ts},test/*}
packages/store/{package.json,tsconfig.json,src/{index.ts,idempotency.ts,raw-payload.ts},test/*}
docs/THREAT-MODEL.md
docs/adr/0003-ingestion-signature-and-idempotency.md
docs/adr/0004-large-payload-persistence.md
docs/validation/phase-1.md   (written at validation step)
```

## Interfaces (sketch)
- `verifyGitHub(raw: Buffer, sig256: string, secret: string): boolean`
- `verifySlack(raw: Buffer, sig: string, timestamp: string, secret: string, now=Date.now()): boolean`
- `idempotency.putIfAbsent(deliveryId: string, meta): Promise<{ firstSeen: boolean }>`
- `rawPayload.store(key: string, bytes: Buffer): Promise<{ payloadRef: string, inline?: Buffer }>`
- `enqueue(priority: 'interactive'|'notification'|'bulk', env: EventEnvelope): Promise<void>`

## Test strategy
- **Unit:** signature verify (valid/invalid/tampered/expired-timestamp), using GitHub's official
  test vector (RESEARCH §5) and a computed Slack signature; idempotency put returns firstSeen
  then false on repeat; envelope correctness.
- **Integration (Testcontainers/LocalStack):** real conditional put against DynamoDB; real enqueue
  to SQS; large-payload S3 offload path; duplicate-delivery drop.
- **Acceptance:** the six numbered conditions above, each an executable test. Show them **failing
  first** (tests-first per the workflow), then passing.
- **Fixtures:** real Slack and GitHub payloads (from `@octokit/webhooks` fixtures and Slack sample
  payloads) committed under `fixtures/`, used by contract-style tests.

## Risks / watch-items
- **Raw-body capture** is the most common way signature verification silently breaks — test it
  explicitly with a body that contains Unicode and exact bytes.
- **LocalStack DynamoDB conditional-put / TTL** fidelity — verify the conditional actually rejects
  duplicates locally; if not, note the deviation.
- **S3 write latency** inside the 500 ms budget (S1-6) — measure; adjust inline-vs-ref threshold.
- **Clock skew** for the Slack 5-minute window — inject `now` for deterministic tests.
- Idempotency TTL vs. replay (S3-1) — document that thread_map (phase 3) is the durable guard.

## ADRs this phase will add
- `0003-ingestion-signature-and-idempotency.md`
- `0004-large-payload-persistence.md` (resolves S1-6: inline threshold + S3 offload, before-ack)

## STOP
Plan only. **Awaiting your approval before writing any phase-1 code.** Phase 1 also assumes phase
0 is merged and green.
