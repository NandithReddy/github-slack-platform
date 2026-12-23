# Phase 5 validation — unfurl and deploy approvals

Date: 2026-12-22. Validated locally (Node 25 dev runtime; CI pins Node 22). Unit suites run in CI
with no cloud. Integration tests (`deploy_approval` + `approver` RLS and lifecycle) ran against the
`make dev` Postgres 16.4. Research gate **O-2 confirmed** first (RESEARCH §10). Gates: **D-10 =
public-only + connect prompt**, **D-11 = hold + expire with notice**, **approver = configured list +
not-requester**.

## Acceptance criteria (from docs/plans/phase-5.md) → evidence

| # | Criterion | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Gate → Slack request | `worker-notify/test/deploy-request.test.ts` — `deployment_protection_rule` → `createApproval` (pending, `expires_at = now + window`) + Approve/Reject message posted to the subscribed channel, message ts recorded | ✅ |
| 2 | Approve records who + calls GitHub | `worker-actions/test/deploy.test.ts` — authorized Approve calls `reviewDeployment(state=approved)`, audit `allowed`, `chat.update`; `github-client/test/client.test.ts` — review endpoint POST + 204 | ✅ |
| 3 | Reject path | `deploy.test.ts` — Reject sends `state=rejected` | ✅ |
| 4 | Separation of duties | `deploy.test.ts` — requester blocked (`canApprove` SoD), non-approver refused, unlinked → connect prompt; all audited, no GitHub call; `store/test/deploy.int.test.ts` — `canApprove` fail-closed/scoped/SoD cases | ✅ |
| 5 | Timeout = hold + notice (D-11) | `worker-actions/test/sweep.test.ts` — expired pending → marked expired + Slack notice; `SweepDeps` has no review dep (structurally no GitHub reject); `store/test/deploy.int.test.ts` — `listExpiredApprovals` + expire lifecycle | ✅ |
| 6 | Unfurl as the linked user | `worker-actions/test/unfurl.test.ts` — linked user's PR link fetched with their token → `chat.unfurl` card | ✅ |
| 7 | Unfurl privacy (D-10) | `unfurl.test.ts` — unlinked public link unfurls; unlinked private/404 → ephemeral connect prompt, no card, no install-token render; repeat paste served from cache; `gateway/test/slack-events.test.ts` — `link_shared` routed to the interactive queue | ✅ |

> **ARCHITECTURE §11 gate — "a gated deployment waits for a Slack approval and records who
> approved":** criteria 1–4 prove it — the webhook creates a pending gate and posts the request; an
> authorized approver's click calls GitHub and writes `decided_by` + an `audit_log` row; an
> unauthorized click is refused and logged with no GitHub call.

## Test summary

- Unit (CI, no cloud): core 28 (links + deploy ids, 8 new), slack-client 9 (`unfurl`),
  github-client 16 (reader 5, `reviewDeployment` 2 new), worker-notify 22 (deploy-request 5 new),
  worker-actions 33 (deploy 8, unfurl 5, sweep 3 new), gateway 29 (link_shared routing 1 new). Full
  repo unit suite green (`make ci`, 18 Turbo tasks, format-check clean).
- Integration (local, gated on `DATABASE_URL`): `store/test/deploy.int.test.ts` — approval
  create/annotate/decide (idempotent second decide), cross-tenant `listExpiredApprovals`, approver
  add/list/remove under RLS, and `canApprove` pure cases. All pass against real Postgres.

## Design decisions realized

- **Routing**: `link_shared` → interactive queue → `worker-actions` unfurl pipeline; deploy request
  posting in `worker-notify`; approve/reject in `worker-actions`. No new app or queue — ADR 0010.
- **Unfurl boundary (D-10)**: linked = own token; unlinked = public-only + connect prompt; never the
  installation token for private content — ADR 0010 (S1-5).
- **Deploy gate (D-11)**: hold + expire with notice, never auto-reject; GitHub keeps its gate state
  (RESEARCH §10) — ADR 0010 (S2-5).
- **Approver model**: fail-closed per-tenant/per-environment list + not-the-requester (SoD); review
  via the installation token (App reviews its own rule), approver identity recorded — ADR 0010.
- **At-most-once review**: claim-before-review with rollback on GitHub failure — ADR 0010.

## Deviations / notes

- **Unfurl cache is process-local** this phase (behind the `CacheStore` interface); Redis is the
  multi-instance backing and a trivial swap (phase 6).
- **Approval expiry** is a 60-second in-worker sweep this phase; the durable scheduler is phase 6.
- **Single deploy channel**: the request posts to the first matching subscription, so one approval
  maps to one message. Multi-channel deploy fan-out is a later refinement.
- The Slack manifest cannot express **unfurl domains**; github.com must be added in the app UI for
  `link_shared` to fire (noted in `manifests/slack-app.dev.json`).
- Host native Postgres shadows Docker on `localhost:5432`; the Postgres run used a throwaway
  `5433:5432` publish of the same container (no committed change).

## Follow-ups into later phases

- Redis-backed unfurl cache; durable approval-expiry scheduler (phase 6).
- Optional standalone `worker-unfurl` + queue if unfurl load warrants independent scaling (phase 6).
- Approver-list and policy management UI (admin surface, phase 7).
- Add Postgres + LocalStack service containers to CI so criteria 1/4/5 run there, not only locally.
