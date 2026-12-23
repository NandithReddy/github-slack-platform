# Threat model

STRIDE-style, expanded per phase; full threat-model review is phase 7 (ARCHITECTURE §11).
Date: 2026-12-22.

## Phase 1 — ingestion edge

Scope: the `gateway` ingestion path (Slack + GitHub → verify → idempotency → persist → enqueue).

## Assets

- Inbound webhook/interaction payloads (may contain repo/PR metadata).
- Signing secrets (Slack signing secret, GitHub webhook secret) and, later, tokens.
- The queue (work not yet done) and the idempotency/thread state.

## Trust boundaries

- Public internet → gateway (only Slack and GitHub paths are exposed).
- Gateway → queue/stores (private).
- Everything inbound is untrusted until its signature verifies.

## STRIDE

| # | Threat | Vector | Mitigation (phase 1) | Status |
| --- | --- | --- | --- | --- |
| S1 | **Spoofing** a webhook/interaction | Forged request without a valid signature | HMAC verification on the **raw body**, constant-time compare; GitHub `X-Hub-Signature-256` (SHA-1 rejected); Slack `v0:` scheme. Absent signature fails closed. | Done + tested |
| S2 | **Tampering** with the body in transit | Modify bytes after signing | Verify raw bytes before any parse; TLS at the edge (ALB/WAF, deployment concern). | Done (verify); TLS = deploy |
| R1 | **Repudiation** of who sent what | — | `request_id` stamped at ingress and carried on the envelope; structured logs. Full audit log = phase 4. | Partial (trace id) |
| I1 | **Information disclosure** via logs | Secrets/tokens in log output | Redaction in `@ghsp/observability` (key + value patterns); no secret is logged. | Done + tested |
| I2 | Disclosure via error messages | Verbose errors to caller | Handlers return terse JSON (`{error: code}`); details only in server-side logs. | Done |
| T1 | **Tampering** via replay | Re-send a captured valid request | Slack 5-minute timestamp window; idempotency conditional-put drops duplicate deliveries. | Done + tested |
| D1 | **DoS** via oversized bodies | Huge payload to exhaust memory | Edge size cap (1 MiB) on raw-body read; content-type allow-list; `413` on exceed. | Done |
| D2 | **DoS** via flood | High request volume | Ack-first + enqueue keeps the path tiny; per-tenant quotas/rate limits are phase 6; WAF rate limiting = deploy. | Deferred (phase 6) |
| D3 | Enqueue failure losing events | Queue/store outage | Persist-before-ack (ADR 0004); enqueue failure returns non-2xx so Slack/GitHub redeliver (S3-7). | Done + tested |
| E1 | **Elevation** via idempotency bypass | Force reprocessing | Conditional put keyed on delivery id; TTL 7 days; `thread_map` is the durable guard (phase 3). | Done (delivery layer) |
| E2 | Secret handling | Secret in env dump / source | Secrets via `@ghsp/config` per environment; `.env` gitignored; gitleaks in CI; `*.pem` ignored. | Done |

## Phase 2 — install, tenancy, token vault

Scope added: `admin-api` (Slack/GitHub OAuth install, user linking, GDPR/CCPA admin, uninstall) and
the `store` tenancy + token vault. New assets: third-party tokens at rest (Slack bot, GitHub user),
the install `state` secret, the KMS token key, and cross-tenant row isolation. Date: 2026-12-22.

| # | Threat | Vector | Mitigation (phase 2) | Status |
| --- | --- | --- | --- | --- |
| S3 | **Spoofing** the install callback | Forge/replay the OAuth `state` to bind an attacker's workspace to a victim's GitHub org | HMAC-signed `state` with `purpose` + `tenantId` claims, constant-time verify, 10-min expiry, random nonce; purpose-mismatch and tamper fail closed (`400`) — ADR 0005 | Done + tested |
| I3 | **Information disclosure** cross-tenant | A query omits `tenant_id`, or a pooled connection carries a prior tenant's context | Postgres RLS on all tenant tables via non-owner `ghsp_app` role; `app.tenant_id` set `LOCAL` per txn; pooling-leak proven with `max:1` (S2-3) — ADR 0005 | Done + tested |
| I4 | Token theft at rest | DB read exposes `xoxb-`/`gho-` tokens | KMS envelope encryption (per-record AES-256-GCM data key, wrapped by KMS, plaintext key zeroed); exports return `has_*_token` booleans, not ciphertext — ADR 0006 | Done + tested |
| I5 | Token leak via export/logs | GDPR export or a log line emits a token | Export is metadata-only (no ciphertext, no plaintext); observability redactor masks token shapes (Phase 0) | Done + tested |
| E3 | **Elevation** via admin/uninstall endpoints | Unauthenticated erase/export/teardown | Constant-time bearer check (`ADMIN_API_TOKEN`) on all `/admin` and `/internal/uninstall` routes; `401` without it | Done + tested |
| R2 | **Repudiation** of install/erase actions | — | `audit_log` table in place; install/erase log with `tenant_id`. Full audit wiring = phase 4 | Partial |
| T2 | **Tampering** to skip RLS | Run tenant queries as table owner (owner bypasses RLS) | Tenant path drops to non-owner `ghsp_app`; owner role used only for install/migrations/admin | Done + tested |

**Right-to-erasure (D-4):** `purgeTenant` (cascade + explicit `audit_log`) serves uninstall
(`app_uninstalled`/`installation.deleted`, S2-7) and GDPR/CCPA erasure through one code path.

## Phase 3 — notifications (`worker-notify`)

Scope added: `worker-notify` (subscription routing, Block Kit rendering, threading, `/github`
commands) and the Slack/GitHub API clients. New assets: Slack message threads (`thread_map`), the
per-channel/per-resource posting integrity, and the decrypted bot token held in memory per call.
Date: 2026-12-22.

| # | Threat | Vector | Mitigation (phase 3) | Status |
| --- | --- | --- | --- | --- |
| I6 | **Information disclosure** to the wrong channel | A notification routed to a channel not subscribed, or across tenants | Subscriptions are RLS-scoped (`withTenant`); routing matches `tenant_id` + `repo` + event + filters before any Slack call — ADR 0007 | Done + tested |
| T3 | **Tampering**/integrity: duplicate or stale Slack messages | At-least-once redelivery posts a second parent; out-of-order events clobber newer state | Atomic `thread_map` claim (one parent, S1-2); monotonic state-version guard refuses stale `chat.update` (S1-4) — ADR 0007 | Done + tested |
| D4 | **DoS**/self-inflicted: Slack 429 storms | Busy repo exceeds 1 msg/s/channel; retry loop worsens it | Typed `SlackRateLimitedError` → requeue honoring `Retry-After`; never read channel history (RESEARCH §4a). Coalescing/limiter = phase 6 — ADR 0008 | Partial (requeue done) |
| I7 | GitHub token overuse / refetch leak | Refetch burns the installation budget; token mishandled | Prefer webhook payload; conditional `If-None-Match` GETs (304 free on primary limit, RESEARCH §8); token minted on demand, cached, treated opaque, never logged — ADR 0008 | Done + tested |
| E4 | **Elevation**: posting to channels the bot shouldn't | Posting to a private channel without authorization | Bot self-joins **public** channels only (`channels:join`); private channels need a human `/invite` — never auto-joined (RESEARCH §9, S2-4) — ADR 0008 | Done + tested |

## Phase 4 — actions (`worker-actions`)

Scope added: `worker-actions` (Slack buttons/modals → GitHub mutations, plus the `/github` commands
moved from `worker-notify`) and the gateway's synchronous modal fast path. New assets: the decrypted
**user** GitHub token held in memory per call, the `policy` table, the `audit_log`, and the
`trigger_id` on the request path. Date: 2026-12-22.

| # | Threat | Vector | Mitigation (phase 4) | Status |
| --- | --- | --- | --- | --- |
| E5 | **Elevation**: acting with more authority than the user has | A user drives a mutation on a repo they cannot touch, or the bot's authority is used instead of theirs | Every mutation uses the **linked user's own** GitHub token (D-9); the bot token is never a mutation fallback; GitHub enforces repo permissions (403 surfaced) — ADR 0009 | Done + tested |
| E6 | **Elevation**: unlinked or out-of-policy action | An unlinked user clicks a button; or an action hits a repo/action a tenant disallows | Unlinked = **refused** + connect prompt, no GitHub call; per-tenant `policy` (RLS-scoped) enforced when set — ADR 0009 | Done + tested |
| R2 | **Repudiation**: no record of who did what | A mutation happens with no attributable trail | Append-only `audit_log` row per **attempt** (allowed/refused/error) with actor, action, target, `request_id` — ADR 0009 | Done + tested |
| S3 | **Spoofing/forgery** of an interaction | A forged `block_actions`/`view_submission` POST drives an action | Slack signature verified at the gateway (Phase 1) before any enqueue or modal open; target decoded from a validated `value`/`private_metadata` | Done + tested |
| T4 | **Tampering** via the modal round trip | The action target is altered between button and submission | Target travels in the button `value` / modal `private_metadata`, re-validated (`repo` shape, numeric ids) on decode; message `ts` is taken from the signed interaction payload, not the client-supplied value — ADR 0009 | Done + tested |
| D5 | **DoS**/self-inflicted: `trigger_id` fast path on the request path | A slow `views.open` ties up the gateway inside the 3-second budget | Exactly **one** Slack call on the request path, then ack; failure is logged and still acked; everything else stays ack-first — ADR 0009 (S1-1) | Done (watch latency) |

## Phase 5 — unfurl and deploy approvals

Scope added: link unfurling (Flow C, in `worker-actions`) and the deploy-approval gate (Flow D:
request posting in `worker-notify`, approve/reject in `worker-actions`). New assets: unfurled GitHub
content shown in Slack, the `deploy_approval` records, the `approver` list, and the installation
token used for the review callback. Date: 2026-12-22.

| # | Threat | Vector | Mitigation (phase 5) | Status |
| --- | --- | --- | --- | --- |
| I8 | **Information disclosure** of private GitHub content via unfurl (S1-5) | Unfurling an unlinked user's private link via the installation token shows data they may lack access to | Linked user → their own token (their visibility); unlinked → **public only**, private/404 → ephemeral connect prompt, **never** the installation token (D-10) — ADR 0010 | Done + tested |
| E7 | **Elevation**: approving a deploy without authority | A non-approver, or the requester, approves a gated deployment | Fail-closed per-tenant/per-environment `approver` list; requester blocked (SoD); unlinked blocked; approval runs as the approver's identity (recorded) — ADR 0010 | Done + tested |
| R3 | **Repudiation**: no record of a deploy decision | A gate is approved/rejected with no attributable trail | Append-only `audit_log` row per attempt (`deploy_approved`/`deploy_rejected`, allowed/refused/error, actor, target, request_id) — ADR 0010 | Done + tested |
| T5 | **Tampering**: forged or replayed approval action | A crafted `block_actions` value drives a decision, or a double-click sends the review twice | Slack signature verified at the gateway; the button carries only an opaque `approvalId` (repo/run/env read from the row); claim-before-review makes the GitHub call at-most-once, rolled back on failure — ADR 0010 | Done + tested |
| D6 | **DoS**/state divergence from a timeout fight (S2-5) | A local auto-reject on timeout races GitHub's own gate state | Hold + expire with **notice**, never auto-reject; GitHub keeps its own gate state (D-11, RESEARCH §10) — ADR 0010 | Done + tested |

## Phase 6 — scale and resilience

Scope added: per-channel + per-tenant token buckets, a per-tenant concurrency cap, per-downstream
circuit breakers, event coalescing, DLQ replay, a durable (leader-locked) scheduler, and a
Redis-backed unfurl cache. New assets: the shared Redis instance (rate/fairness/coalesce state and
the unfurl cache) and the DLQ-replay operator tool. Date: 2026-12-22.

| # | Threat | Vector | Mitigation (phase 6) | Status |
| --- | --- | --- | --- | --- |
| D7 | **DoS**: one tenant starves others on a shared worker (S2-1) | A tenant floods events and monopolizes the consumer pool | Per-tenant Redis concurrency cap (claim-and-bound, safety lease); over-cap messages requeue so a flood backs up in the queue, not the pool — ADR 0011 | Done + tested |
| D8 | **DoS**: hammering a failing downstream amplifies an outage | Slack/GitHub errors are retried hard, worsening the outage and burning rate budget | Per-downstream circuit breaker: opens on repeated failure, requeues while open, half-opens one probe; a 429 requeues without tripping it — ADR 0011 | Done + tested |
| D9 | **Self-inflicted rate-limit** against Slack | Bursts exceed Slack's ~1 msg/s/channel or per-workspace method limits | Per-channel + per-tenant Redis token buckets pace posts; a denied token requeues (never drops); Slack `Retry-After` also backs off — ADR 0011 | Done + tested |
| T6 | **Tampering/abuse** of the DLQ-replay tool | Replaying the wrong queue, or an unbounded loop on a poison message | Replay is bounded by `max`, send-before-delete (at-least-once), per-priority; an operator-run CLI, not an inbound path — ADR 0011 | Done + tested |
| I9 | **Information disclosure** via shared Redis across tenants | One tenant's keys collide with another's, leaking state | Keys are namespaced per concern and carry the tenant/channel id; Redis holds only pacing counters, coalesce versions and unfurl-cache values (already-authorized content) with TTLs — ADR 0011 | Done |
| D10 | **Split-brain scheduler** running a job on every instance | Each instance's `setInterval` fires the sweep, duplicating work | Durable scheduler gated by a Postgres advisory leader lock (`pg_try_advisory_lock`), taken per tick: only the holder runs due jobs — ADR 0011 | Done + tested |

## Phase 7 — operate

Scope added: tamper-evident audit log (per-tenant SHA-256 hash chain), health/readiness/metrics
across services, a token-guarded admin surface + read-only dashboard, runbooks and an on-call drill.
This phase is also the **consolidated threat-model review** across all phases (ARCHITECTURE §11) —
the per-phase tables above are reaffirmed, and the automated `/security-review` outcome is recorded
in docs/validation/phase-7.md (gate: no open high findings). New assets: the audit chain hashes, the
metrics surface, and the admin bearer. Date: 2026-12-23.

| # | Threat | Vector | Mitigation (phase 7) | Status |
| --- | --- | --- | --- | --- |
| T7 | **Tampering** with the audit trail (S3-4) | A row is edited, deleted or reordered via direct DB access to hide or forge an action | Per-tenant SHA-256 hash chain (`prev_hash` → `row_hash`); `verifyAuditChain` detects any edit/delete/reorder; appends serialized by a per-tenant advisory lock — ADR 0012 | Done + tested |
| I10 | **Information disclosure** via the admin/metrics surface | An unauthenticated caller reads audit data, approvers, policy or subscriptions | Every `/admin/*` data endpoint is constant-time bearer-guarded; `/metrics` and `/readyz` carry no tenant secrets (counters + reachability only); the dashboard holds the token only in the operator's browser tab | Done + tested |
| E8 | **Elevation** by forging the admin bearer | Guessing or timing the admin token | Constant-time compare (`timingSafeEqual`) with length check; token is a config secret, never logged (redaction) | Done + tested |
| D11 | **DoS** via an unauthenticated readiness/metrics probe | Hammering `/readyz` runs dependency checks | Cheap checks (a `SELECT 1`, a Redis `GET`, an SQS `GetQueueUrl`); no tenant data; rate-limiting/WAF is a deployment concern (ARCHITECTURE §10) | Accepted (local) |

## Residual / follow-ups

- **Per-tenant fairness and rate limiting** (REVIEW S2-1), **coalescing** of rapid events, and the
  per-channel token bucket: **done in phase 6** (ADR 0011) — concurrency cap + token buckets +
  coalescer, exercised by the 500 eps load test.
- **Rate-limited first-post latency**: a 429 on the very first post waits out the `thread_map`
  claim lease before retrying (ADR 0007); bounded, and now also fronted by the phase-6 per-channel
  token bucket so the first post is paced before it can 429.
- **Gateway → admin-api uninstall wiring**: endpoints exist and are tested; connect the Phase 1
  ingestion seam to them (or the worker) so teardown is end-to-end.
- **Residency enforcement** (D-4): only a seam today; region-aware routing/storage deferred.
- **CI integration coverage**: RLS/vault/export and the `thread_map` claim/version tests are proven
  locally only; add Postgres + LocalStack service containers to CI.
- **Slack `event_id` stability across retries** not vendor-documented (RESEARCH §3): dedupe still
  keyed on `event_id`; state-based rendering keeps any slip harmless.
- **Audit tamper-evidence** (REVIEW S3-4): **done in phase 7** (ADR 0012) — per-tenant SHA-256 hash
  chain with `verifyAuditChain`, exercised by `audit-chain.int.test.ts` and the admin verify
  endpoint.
- **Action message-update race** (ADR 0009): the courtesy `chat.update` after an action can briefly
  race the authoritative webhook re-render; the state-version guard (S1-4) makes the final state
  correct, so the window is cosmetic.
- **Modal fast-path latency** (S1-1): the gateway's synchronous `views.open` must stay a single
  call inside the 3-second budget; measured in validation, revisit if a token fetch slows it.
- **Unfurl cache is process-local** (ADR 0010): **resolved in phase 6** — the `CacheStore` is now
  Redis-backed for multi-instance de-duplication (ADR 0011).
- **Approval expiry is a periodic in-worker sweep** (ADR 0010): **resolved in phase 6** — the sweep
  runs in the durable, leader-locked scheduler (ADR 0011), so only one instance runs it; a worker
  outage still pauses expiry (the record and GitHub gate are unaffected), now only until another
  instance wins the lock.
- **Interactive path is ungated** (ADR 0011): the backpressure gate is applied on the notification
  posting path only, to keep slash-command/interaction responses low-latency; revisit if the
  interactive queue needs the same protection.
- **Deploy requester identity** depends on the approver being GitHub-linked to enforce SoD; an
  unlinked clicker is blocked outright, so SoD cannot be bypassed by not linking.
- **TLS, WAF, network isolation**: deployment concerns (ARCHITECTURE §10), out of local scope.
