# Phase 3 validation — notifications (`worker-notify`)

Date: 2026-12-22. Validated locally (Node 25 dev runtime; CI pins Node 22). Integration tests ran
against the `make dev` stack: Postgres 16.4 (subscriptions RLS) and LocalStack DynamoDB
(`thread_map`). Research gates O-1 and O-4 confirmed first (RESEARCH §8/§9).

## Acceptance criteria (from docs/plans/phase-3.md) → evidence

| # | Criterion | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Subscription routing with filters | `worker-notify/test/notify.test.ts` (posts to subscribed channel; nothing when unsubscribed; branch/author/label filters) + `store/test/subscriptions.int.test.ts` (match by event type, empty = all) against real Postgres | ✅ |
| 2 | Atomic first-post (S1-2) | `store/test/thread-map.int.test.ts` — two concurrent `claimThread` against **real DynamoDB**, exactly one wins; `notify.test.ts` — concurrent duplicate yields one parent | ✅ |
| 3 | Updating thread, no second parent | `notify.test.ts` open→approve→merge: 1 parent, 2 edits, 2 threaded replies | ✅ |
| 4 | State-version guard (S1-4) | `thread-map.int.test.ts` (older refused, newer accepted, real DynamoDB conditional write); `notify.test.ts` (out-of-order delivery → `skippedStale`, no edit) | ✅ |
| 5 | State-based rendering | `worker-notify/test/render.test.ts` (open/approved/merged deterministic Block Kit; labels + base branch) | ✅ |
| 6 | Rate limits (S2-2) | `notify.test.ts` (Slack 429 → `rateLimited` requeue signal, no post, nothing committed); `github-client/test/client.test.ts` (conditional GET → 304 reuse; 403 remaining-0 → `GithubRateLimitedError`) | ✅ |
| 7 | Channel membership (S2-4) | `notify.test.ts` (public self-join + retry; private channel skipped, no crash); `command.test.ts` (subscribe prompts `/invite` for private) | ✅ |
| 8 | Subscription management | `command.test.ts` (`subscribe`/`unsubscribe`/`list`, malformed repo, not-installed, usage) | ✅ |
| 9 | `resource_key` scheme (S3-6) | `core/test/resource-key.test.ts` (PR/issue/check/workflow/deploy/release/push; check/workflow attach to PR; fallback) | ✅ |

> **ARCHITECTURE §11 gate — "opening, approving and merging a pull request produces one threaded,
> updating Slack message":** criterion 3's open→approve→merge test asserts exactly one parent
> message, edited in place, with milestone replies in-thread.

## Test summary

- Unit (run in CI, no cloud): core 15 (9 new resource_key), slack-client 7, github-client 4,
  worker-notify 21 (render 4, notify 9, command 8). Full repo unit suite green (`make ci`, 17 Turbo
  tasks, format-check clean).
- Integration (local, gated on `DATABASE_URL`/`AWS_ENDPOINT_URL`): store 15 total — subscriptions
  RLS (3 new), **thread_map atomic claim + version guard** (3 new), plus phases 1–2. All pass.

## Design decisions realized

- **Standard queue + state reconciliation** (not FIFO), with a **monotonic state-version guard** so
  order-independence is enforced by version, not queue ordering — ADR 0007 (S1-3).
- **Atomic `thread_map` claim** (conditional `PutItem` + lease) → one parent per resource under
  at-least-once delivery — ADR 0007 (S1-2).
- **State-version guard** on `chat.update` (conditional advance) → no stale overwrite — ADR 0007 (S1-4).
- **Injected Slack/GitHub clients** with typed rate-limit + membership errors; conditional GETs
  (304 free on primary limit); bot self-joins public channels only — ADR 0008 (S2-2, S2-4).
- **`resource_key` scheme** with check/workflow→PR attachment — core (S3-6).

## Deviations / notes

- A **429 on the very first post** holds the `thread_map` claim and waits out the lease
  (`CLAIM_LEASE_SECONDS`) before a retry posts — bounded, documented in ADR 0007; the phase-6
  limiter/coalescing reduces it.
- Phase 3 renders from the **webhook payload**; the GitHub conditional-GET client is built and
  tested but wired on demand (state reconciliation is a seam until a case needs it).
- The host's native Postgres shadows the Docker container on `localhost:5432`; the Postgres
  integration run used a throwaway `5433:5432` publish of the same container (no committed change).
- `worker-notify` consumes both the **notification** (GitHub) and **interactive** (slash command)
  queues in phase 3; button/action handling and command ownership move to `worker-actions` in phase 4.

## Follow-ups into later phases

- Per-tenant fairness, per-channel token bucket, and event **coalescing** (phase 6, REVIEW S2-1).
- Slack **actions** (approve/merge/comment buttons, modals) and the `trigger_id` sync fast path
  (phase 4, REVIEW S1-1).
- Wire conditional refetch (ETag cache in Redis) where a render needs state beyond the payload.
- Add Postgres + LocalStack service containers to CI so criteria 1/2/4 run there, not only locally.
