# ADR 0003 — Ingestion: signatures, idempotency, and the gateway contract

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 1 (ingestion and security)
- Resolves: REVIEW **S1-1** (contract), **S1-2** (semantics), **S1-3**, **S2-7**, **S3-7**;
  RESEARCH §1, §3, §5 (confirmed 2026-12-22)

## Context

The gateway verifies and acknowledges Slack and GitHub requests fast, then does all real work
asynchronously (ARCHITECTURE §3, §4). Phase 1 fixes the ingestion contract the rest of the
system depends on.

## Decisions

1. **Signature verification on the raw body, constant-time** (RESEARCH §1, §5):
   - GitHub: `X-Hub-Signature-256` = `sha256=` + HMAC-SHA256(secret, raw bytes); legacy
     `X-Hub-Signature` (SHA-1) is rejected. Header absent ⇒ reject. Verified with GitHub's
     official test vector as a fixture.
   - Slack: base string `v0:{X-Slack-Request-Timestamp}:{raw body}`, HMAC-SHA256, hex, `v0=`
     prefix, `timingSafeEqual`. Reject timestamps more than **5 minutes** from now.
   - The raw bytes are captured before any JSON/form parsing; a size cap and content-type
     allow-list are enforced at the edge.

2. **Idempotency = conditional put** keyed by delivery id (GitHub `X-GitHub-Delivery`, Slack
   `event_id`) on the DynamoDB `idempotency` table (`attribute_not_exists`, TTL 7 days). A
   duplicate returns `200` and enqueues nothing (REVIEW S1-2 at the delivery layer; `thread_map`
   is the durable guard added in phase 3). Slack `x-slack-retry-num > 0` is treated as a retry
   signal. Note (RESEARCH §3): Slack does not explicitly document `event_id` stability across
   retries; state-based rendering keeps any slip harmless.

3. **Lifecycle handshakes are first-class** (S2-7): Slack `url_verification` echoes `challenge`;
   GitHub `ping` returns `200` — both before any enqueue. `app_uninstalled` / `installation.deleted`
   purge is deferred to phase 2.

4. **Standard SQS queues by default** (S1-3): the queue abstraction does not hard-code FIFO.
   Priority is interactive / notification / bulk; FIFO is reserved for a named ordering invariant
   (finalized phase 6). Commands and interactions → interactive; webhooks and Slack events →
   notification.

5. **Enqueue failure returns non-2xx** (S3-7) so the sender retries (Slack ≤3×; GitHub
   redelivers). The durability boundary is "payload persisted + enqueued", which precedes `200`.

6. **Modal sync fast-path is reserved, not implemented** (S1-1): the interactions route has a seam
   to make one synchronous Slack `views.open` call before enqueue. Phase 4 implements it.

7. **Envelope `type`** accepts single-segment lower_snake (e.g. `push`, `link_shared`) as well as
   dotted types; `resource_key` for non-PR/issue events uses a documented fallback until phase 3
   finalizes the scheme (REVIEW S3-6).

## Consequences

- Gateway handlers are pure over `(method, path, headers, rawBody, deps)` for deterministic tests;
  the HTTP server is a thin adapter.
- Stores and the queue producer are injected, so unit tests use in-memory fakes (CI needs no
  cloud) and integration tests exercise LocalStack.
