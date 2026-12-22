# Threat model — ingestion edge (phase 1)

Scope: the `gateway` ingestion path (Slack + GitHub → verify → idempotency → persist → enqueue).
STRIDE-style first pass, focused on the edge. Expanded per phase; full threat-model review is
phase 7 (ARCHITECTURE §11). Date: 2026-12-22.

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

## Residual / follow-ups

- **Per-tenant fairness and rate limiting** (REVIEW S2-1): phase 6.
- **Tenant resolution + RLS** (phase 2): phase 1 uses `tenant_id = null`.
- **`app_uninstalled` / `installation.deleted` purge** (S2-7): phase 2.
- **Slack `event_id` stability across retries** not vendor-documented (RESEARCH §3): dedupe still
  keyed on `event_id`; state-based rendering keeps any slip harmless.
- **TLS, WAF, network isolation**: deployment concerns (ARCHITECTURE §10), out of local scope.
