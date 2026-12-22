# Phase 4 validation — actions (`worker-actions`)

Date: 2026-12-22. Validated locally (Node 25 dev runtime; CI pins Node 22). Unit suites run in CI
with no cloud. Integration tests (policy RLS + `appendAudit`) ran against the `make dev` Postgres
16.4. No new research gates this phase (Slack 3-second rule RESEARCH §2; GitHub action APIs are
standard REST). Gate **D-9 = block + connect prompt** and **full modal scope** confirmed before
building.

## Acceptance criteria (from docs/plans/phase-4.md) → evidence

| # | Criterion | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Act as the linked user | `worker-actions/test/interaction.test.ts` — approve/merge call the injected user-token client; `main.ts` wires `userTokenFor` → `user_link` decrypt via the KMS vault | ✅ |
| 2 | Unlinked = blocked + logged (D-9) | `interaction.test.ts` — unlinked click → `refused`, no GitHub call, connect prompt, `audit_log` row `refused`; same for the modal submission | ✅ |
| 3 | Policy enforced | `interaction.test.ts` (set policy disallows repo → refused + audited, no call); `store/test/policy-audit.int.test.ts` — `evaluatePolicy` permissive-when-unset, enforced-when-set, against real Postgres | ✅ |
| 4 | Audit log every attempt | `interaction.test.ts` (allowed/refused/error outcomes recorded); `policy-audit.int.test.ts` — `appendAudit` + `listAudit` round trip (actor/action/target/outcome/request_id) under RLS | ✅ |
| 5 | GitHub errors surfaced, no merge retry | `interaction.test.ts` — `GithubForbiddenError` (403) → `error` outcome, plain-words surface, no message update; `github-client/test/user-client.test.ts` — 403 maps to `GithubForbiddenError` with the GitHub message; merge is a single call | ✅ |
| 6 | Message feedback | `interaction.test.ts` — success → `chat.update` (buttons removed, result shown) using the payload's channel + `ts`, plus a `response_url` confirmation | ✅ |
| 7 | Modal fast path (S1-1) | `gateway/test/slack-interactions.test.ts` — Comment button opens the modal synchronously and does **not** enqueue; direct buttons enqueue; `view_submission` acks empty-200 **and** enqueues; forged signature opens nothing; `worker-actions/test/interaction.test.ts` — the submission posts the comment as the linked user | ✅ |

> **ARCHITECTURE §11 gate — "an action runs as the linked user, and an unauthorized one is refused
> and logged":** criteria 1–2 prove both halves directly — a linked user's click calls GitHub with
> that user's token; an unlinked (and a policy-denied) click is refused with no GitHub call and an
> `audit_log` row.

## Test summary

- Unit (run in CI, no cloud): core 20 (actions 5 new), slack-client 8 (`openModal`),
  github-client 9 (user-client 5 new incl. 403), worker-actions 17 (interaction 9, command 8 moved
  from worker-notify), worker-notify 17 (render 8 incl. 4 new button tests, notify 9), gateway 28
  (slack-interactions 6 new). Full repo unit suite green (`make ci`: 18 Turbo tasks, format-check
  clean).
- Integration (local, gated on `DATABASE_URL`): store `policy-audit.int.test.ts` (5) against real
  Postgres — policy upsert/get, audit append/list (allowed + refused), `evaluatePolicy` pure cases;
  plus subscriptions RLS (3) and pg (4). All pass. (DynamoDB/S3/KMS integration suites are
  unchanged from phase 3 and skip without LocalStack.)

## Design decisions realized

- **Act as the linked user** (D-9): user token from `user_link`, KMS-decrypted; bot token never a
  mutation fallback; unlinked refused — ADR 0009.
- **Per-tenant policy**, permissive-when-unset / enforced-when-set (RLS-scoped) — ADR 0009.
- **Append-only audit** of every attempt (allowed/refused/error) with `request_id` — ADR 0009.
- **Synchronous modal fast path** in the gateway (`views.open` on the request path, no enqueue),
  behind injected `resolveBotToken`/`openModal`; `view_submission` acks empty-200 then enqueues —
  ADR 0009 (S1-1).
- **One interactive consumer**: `/github` commands moved to `worker-actions`; `worker-notify`
  consumes only the notification queue — ADR 0009.
- **Shared action contract** in `@ghsp/core` (`ACTION_IDS`, target codec, modal view builder) —
  ADR 0009.

## Deviations / notes

- **Message `ts` not in the button value.** It is unknown at render time, so action buttons carry
  only `repo` + PR number + `channelId`; the worker reads the channel + `ts` from the signed
  interaction payload. The comment modal's `private_metadata` carries `channelId` (the
  `view_submission` payload has no channel) so the ephemeral confirmation reaches the right place.
- **Courtesy update vs authoritative render.** The post-action `chat.update` is a courtesy; the
  state-version-guarded re-render from the resulting GitHub webhook (ADR 0007) is authoritative, so
  the brief race is cosmetic.
- **Gateway gains Postgres + vault + Slack** only for the modal fast path (`resolveBotToken`,
  `openModal`); absent those capabilities it falls back to enqueuing — the rest stays ack-first.
- The host's native Postgres shadows the Docker container on `localhost:5432`; the Postgres
  integration run used a throwaway `5433:5432` publish of the same container (no committed change).

## Follow-ups into later phases

- **Audit tamper-evidence** (hash chain) — phase 7 (REVIEW S3-4).
- **Richer policy** (per-user, per-branch) and a tenant admin surface to edit `policy`.
- **State reconciliation after an action** beyond the webhook re-render, if a case needs it.
- Add Postgres + LocalStack service containers to CI so criteria 3/4 run there, not only locally.
