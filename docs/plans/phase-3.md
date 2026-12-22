# Phase 3 plan — Notifications (`worker-notify`)

Status: **DONE (2026-12-22).** Built tests-first; acceptance 1–9 proven — see
[docs/validation/phase-3.md](../validation/phase-3.md). Decisions recorded in ADR 0007 (notification
pipeline) and ADR 0008 (platform API clients). Depends on phases 0–2 and the resolved research gates
O-1 (GitHub 304 free on primary limit — RESEARCH §8) and O-4 (Slack channel membership — RESEARCH
§9). Implements the REVIEW items due this phase: **S1-2** (atomic thread_map first-post), **S1-4**
(state-version guard on `chat.update`), **S2-2** (ETag conditional refetch), **S2-4** (bot channel
membership), **S3-6** (`resource_key` for non-PR/issue events).

## Acceptance test (from ARCHITECTURE §11, phase 3)

> **Done when:** opening, approving and merging a pull request produces **one threaded, updating**
> Slack message.

Concretely, phase 3 is done when automated tests prove:

1. **Subscription routing.** An event for a subscribed `repo` + `event_type` is delivered to the
   subscribed channel; `filters` (branch, label, author) include/exclude correctly; an event with
   no matching subscription produces no Slack call.
2. **Atomic first-post (S1-2).** The first event for a resource posts **one** parent message and
   claims `thread_map` with a conditional put *before* posting; a concurrent/duplicate delivery
   finds the claim and does **not** create a second parent.
3. **Updating thread.** Later events for the same resource **edit** the parent via `chat.update`
   (keyed by stored `ts`), and post a threaded reply when the event warrants one — never a second
   parent.
4. **State-version guard (S1-4).** An event carrying an **older** `state_version` than the one last
   written does not overwrite the parent; the newer render wins regardless of delivery order.
5. **State-based rendering.** Block Kit is rendered from the resource's **current state** (open →
   approved → merged), deterministically, as pure functions of state.
6. **Rate limits (S2-2 budget).** A Slack `429` re-queues the message honoring `Retry-After` with
   no duplicate post; GitHub refetch uses `If-None-Match` and treats a `304` as current (free on
   the primary limit, RESEARCH §8).
7. **Channel membership (S2-4).** For a **public** channel the bot self-joins (`conversations.join`,
   `channels:join`); for a **private** channel it detects non-membership and replies with an
   ephemeral "invite the bot" prompt rather than failing.
8. **Subscription management.** `/github subscribe <#channel> <owner/repo> [events]`,
   `/github unsubscribe …`, and `/github list` create/remove/list `subscription` rows and reply via
   `response_url`.
9. **`resource_key` scheme (S3-6).** PR, issue, check_run, workflow_run, deployment and release have
   a defined key; check_run/workflow_run **attach to the PR thread** when the payload carries the PR.

## Scope (only this)

- **`packages/store`** additions: Postgres migration `0003_subscriptions` (`subscription` table +
  RLS policy) and a tenant-scoped subscription repo; a **DynamoDB `thread_map` repo** with an
  **atomic claim** (`attribute_not_exists`) + `ts`/`state_version` update + read.
- **`packages/slack-client`** (new): a thin Slack Web API client — `chat.postMessage`,
  `chat.update`, `chat.postEphemeral`, `conversations.join`, and `response_url` reply — over an
  **injected `fetch`**, with `429`/`Retry-After` surfaced and membership errors typed.
- **`packages/github-client`** (new): installation-token minting (JWT → installation token, 1 h,
  **opaque**) and a **conditional GET** helper (`If-None-Match`/ETag) for state reconciliation.
  Tokens never length-validated (RESEARCH §6).
- **`apps/worker-notify`** (new): consume the notification queue → parse envelope → load payload
  (inline or S3) → match subscriptions → render Block Kit from current state → claim/get
  `thread_map` → post or update with the **state-version guard** → handle `429`/membership. Plus the
  `/github …` command processor (source = slack) replying via `response_url`.
- **`resource_key`** scheme for the events above (`packages/core`), with the check/workflow→PR
  attachment rule.
- Docs: ADR 0007 (notification pipeline: standard-queue + state reconciliation, atomic thread_map,
  state-version guard, rendering), ADR 0008 (platform API clients + rate-limit handling),
  THREAT-MODEL update, `docs/validation/phase-3.md`; Slack manifest scopes (`channels:join`,
  `chat:write.public`).

**Explicitly NOT in phase 3:** Slack **actions**/buttons that call GitHub (phase 4 — messages here
render *status*, not action buttons that mutate), link **unfurl** (phase 5), deploy approvals
(phase 5), full **per-tenant fairness / coalescing / FIFO / circuit breakers / DLQ replay**
(phase 6 — phase 3 keeps a simple per-channel limiter + requeue seam), an admin **UI**, and real
Slack/GitHub app registration (owner does this when going live).

## Design decisions baked in

- **Standard queues + state reconciliation (S1-3).** Workers render from current state; order
  independence comes from the state-version guard, not FIFO. FIFO is a phase-6 option.
- **Atomic thread_map first-post (S1-2).** `claimThread(key)` does a conditional `PutItem`
  (`attribute_not_exists`) with a short lease TTL; the claimer posts and writes the real `ts`; a
  loser reads the existing entry (and waits for `ts` if the claim is mid-flight). No duplicate
  parents under at-least-once delivery.
- **State-version guard (S1-4).** `thread_map` stores `state_version`; `chat.update` is refused when
  the incoming `state_version` ≤ the stored one. `state_version` is derived from the resource's
  monotonic `updated_at` (epoch ms) and already carried on the envelope.
- **Prefer payload, refetch conditionally (S2-2).** Render from the webhook payload where it is
  sufficient; when a refetch is needed, use `If-None-Match` with an ETag cached in Redis — a `304`
  is free on the primary limit (RESEARCH §8).
- **Membership (S2-4).** Public → `conversations.join`; private → ephemeral invite prompt. Never
  read channel history (RESEARCH §4a); `thread_map` is authoritative.
- **Metadata only (D-5).** `thread_map` stores `ts`, `state_version`, ETag ref — never message text.
- **Injected clients.** Slack and GitHub clients are interfaces; unit tests use fakes, so the whole
  pipeline builds and tests with **no network**. Integration tests (DynamoDB/Postgres) gate on env.

## `resource_key` scheme (S3-6)

| Event | Key | Thread behavior |
| --- | --- | --- |
| `pull_request.*`, `pull_request_review.*` | `pr:<org>/<repo>#<number>` | Parent per PR; reviews reply in-thread |
| `issues.*`, `issue_comment.*` | `issue:<org>/<repo>#<number>` | Parent per issue |
| `check_run.*`, `check_suite.*` | PR's `pr:` key when the payload lists an associated PR; else `checks:<org>/<repo>@<headSha>` | Attach to PR thread when possible (reply), else own thread |
| `workflow_run.*` | associated `pr:` key when present; else `workflow:<org>/<repo>#<runId>` | As above |
| `deployment*` | `deployment:<org>/<repo>#<id>` | Own thread |
| `release.*` | `release:<org>/<repo>#<tag>` | Own thread |
| `push` | `push:<org>/<repo>@<ref>` | Own thread (coalescing is phase 6) |

## Tasks, in order (each tests-first)

1. **`resource_key` scheme** (`packages/core`): extend builders (check/workflow/push) + the
   check→PR attachment resolver. Unit tests over fixtures.
2. **Subscription store** (`packages/store`): migration `0003_subscriptions` (+ RLS); tenant-scoped
   repo (`createSubscription`, `listMatching(repo, eventType)`, `deleteSubscription`, `list`).
   Integration test (RLS-scoped).
3. **thread_map repo** (`packages/store`, DynamoDB): `claimThread`, `commitThread(ts, stateVersion)`,
   `getThread`, `tryAdvanceVersion`. Integration test proves the atomic claim (S1-2) and that an
   older version is refused (S1-4).
4. **slack-client** (`packages/slack-client`): `postMessage`, `update`, `postEphemeral`,
   `joinConversation`, `replyViaResponseUrl`; typed `SlackRateLimited`/`SlackNotInChannel`. Unit
   tests over an injected `fetch` (429, not_in_channel, ok).
5. **github-client** (`packages/github-client`): installation token mint + conditional GET
   (`If-None-Match` → 200 body / 304 reuse). Unit tests over injected `fetch`; token treated opaque.
6. **Block Kit rendering** (`apps/worker-notify/render`): pure `renderPullRequest(state)` →
   Block Kit; open/approved/merged variants + a reply builder. Snapshot/shape unit tests.
7. **worker-notify pipeline**: envelope → payload load → subscription match → render → claim/get
   thread_map → post/update with state-version guard → 429 requeue + membership handling. Unit
   tests over fakes cover acceptance 1–7.
8. **`/github` command processor**: parse `subscribe|unsubscribe|list`, mutate subscriptions, reply
   via `response_url`; public-channel self-join, private-channel invite prompt (S2-4). Unit tests.
9. **Docs**: ADR 0007, ADR 0008, THREAT-MODEL phase-3 section, `docs/validation/phase-3.md`, Slack
   manifest scopes.

## Interfaces (sketch)

- core: `resourceKey.checkRun(...)`, `resourceKey.workflowRun(...)`, `resourceKey.push(...)`,
  `resolveResourceKey(event): string`
- store: `subscriptions` repo (tenant-scoped); `threadMap.claimThread(key)`,
  `threadMap.commitThread(key, ts, stateVersion)`, `threadMap.getThread(key)`,
  `threadMap.tryAdvanceVersion(key, stateVersion)`
- slack: `createSlackClient({ token, fetch }).postMessage/update/postEphemeral/joinConversation/replyViaResponseUrl`
- github: `createGithubClient({ appId, privateKey, installationId, fetch }).conditionalGet(url, etag?)`
- worker: `handleNotification(envelope, payload, deps): Promise<Result>`; `handleCommand(cmd, deps)`

## Test strategy

- **Unit (CI, no cloud):** resource_key mapping; subscription matching/filters; Block Kit shape per
  state; pipeline over fake Slack/GitHub/thread_map proving acceptance 1–7 (atomic claim, update not
  re-post, state-version guard, 429 requeue, membership); command parsing.
- **Integration (local, gated on `DATABASE_URL`/`AWS_ENDPOINT_URL`):** subscription RLS; **thread_map
  atomic claim + version refusal** against real DynamoDB (the S1-2/S1-4 proof).

## Risks / watch-items

- **Duplicate parents (S1-2)** — the central risk; the atomic-claim test must simulate two
  concurrent claimers.
- **Stale overwrite (S1-4)** — the version-guard test must deliver events out of order.
- **Slack per-channel 1 msg/s + 429** — honor `Retry-After`; coalescing deferred to phase 6.
- **Private channels** — bot cannot self-join; must prompt for invite, never crash (S2-4).
- **LocalStack DynamoDB fidelity** for conditional writes (already trusted from phase 1 idempotency).

## ADRs this phase will add

- `0007-notification-pipeline.md` (standard-queue + reconciliation, atomic thread_map, version guard)
- `0008-platform-api-clients.md` (Slack/GitHub clients, rate-limit + conditional-request handling)

## STOP

Research gates O-1/O-4 confirmed and recorded (RESEARCH §8/§9). Proceeding to build tests-first
against this plan.
