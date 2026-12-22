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

## Residual / follow-ups

- **Per-tenant fairness and rate limiting** (REVIEW S2-1), **coalescing** of rapid events, and the
  per-channel token bucket: phase 6. Phase 3 requeues on 429 but does not yet coalesce.
- **Rate-limited first-post latency**: a 429 on the very first post waits out the `thread_map`
  claim lease before retrying (ADR 0007); bounded, revisited with the phase-6 limiter.
- **Gateway → admin-api uninstall wiring**: endpoints exist and are tested; connect the Phase 1
  ingestion seam to them (or the worker) so teardown is end-to-end.
- **Residency enforcement** (D-4): only a seam today; region-aware routing/storage deferred.
- **CI integration coverage**: RLS/vault/export and the `thread_map` claim/version tests are proven
  locally only; add Postgres + LocalStack service containers to CI.
- **Slack `event_id` stability across retries** not vendor-documented (RESEARCH §3): dedupe still
  keyed on `event_id`; state-based rendering keeps any slip harmless.
- **TLS, WAF, network isolation**: deployment concerns (ARCHITECTURE §10), out of local scope.
