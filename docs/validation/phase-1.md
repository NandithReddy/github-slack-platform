# Phase 1 validation — ingestion and security

Date: 2026-12-22. Validated locally (Node 25 dev runtime; CI pins Node 22) with LocalStack up
via `make dev`.

## Acceptance criteria (from docs/plans/phase-1.md) → evidence

| # | Criterion | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Valid Slack-signed and GitHub-signed requests accepted and acked **< 500 ms** | `apps/gateway/test/latency.test.ts` (handler), `apps/gateway/test/server.test.ts` (full HTTP round trip) — both assert `< 500 ms` | ✅ |
| 2 | Forged / bad-signature rejected, no enqueue, no state change | `github-webhook.test.ts` (forged → 401, 0 enqueues), `slack-events.test.ts` (forged → 401) | ✅ |
| 3 | Expired Slack timestamp (> 5 min) rejected | `verify-slack.test.ts`, `slack-events.test.ts` (expired → 401, 0 enqueues) | ✅ |
| 4 | Duplicate delivery dropped (conditional put) | `github-webhook.test.ts` (fake), **and** `packages/store/test/idempotency.int.test.ts` against **real LocalStack DynamoDB** (`attribute_not_exists`) | ✅ |
| 5 | Envelope well-formed, carries `request_id`, lands on correct priority queue | `github-webhook.test.ts`, `slack-events.test.ts` (assert `source`/`type`/`resource_key`/`request_id`, `priority = notification`); `packages/queue/test/enqueue.int.test.ts` round-trips through real SQS | ✅ |
| 6 | Slack `url_verification` challenge and GitHub `ping` handled | `slack-events.test.ts` (challenge echoed), `github-webhook.test.ts` (`ping` → `{pong:true}`, no enqueue) | ✅ |

## Test summary

- Unit (run in CI, no cloud): gateway 22, queue 5, core 6, config 7, observability 3.
- Integration (run locally against LocalStack; auto-skip when `AWS_ENDPOINT_URL` unset):
  store 3 (DynamoDB conditional put, S3 inline + offload), queue 1 (SQS enqueue+receive). All pass.

## Latency (local, LocalStack)

- Inline path (small payload) handler time: sub-millisecond to a few ms; full HTTP round trip in
  `server.test.ts` well under the 500 ms budget.
- S3 offload path (ADR 0004): ~75 ms for a 4 KiB object against LocalStack (not representative of
  production S3). Only taken for payloads > 200 KiB. Revisit the threshold with production numbers.

## Deviations / notes

- `EventEnvelope.type` relaxed to accept single-segment lower_snake types (`push`, `link_shared`)
  as well as dotted ones (ADR 0003); `resource_key` for non-PR/issue events uses a `repo:` fallback
  until phase 3 (REVIEW S3-6).
- LocalStack DynamoDB honored the conditional put and TTL spec; no fidelity gap observed for this
  path (watch item from phase-1 plan).
- CI does not yet run the LocalStack integration tests (no service container). Follow-up: add a
  LocalStack service to CI so criteria 4/5 are also proven there, not only locally.

## Follow-ups into later phases

- Tenant resolution + Postgres RLS (phase 2); `app_uninstalled`/`installation.deleted` purge (phase 2).
- Per-tenant fairness, rate limiting, FIFO-where-needed (phase 6).
- Finalize `resource_key` scheme for check/workflow/deployment/release events (phase 3, REVIEW S3-6).
