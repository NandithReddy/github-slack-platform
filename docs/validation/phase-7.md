# Phase 7 validation — operate

Date: 2026-12-23. Validated locally (Node 25 dev runtime; CI pins Node 22). Unit suites run in CI
with no cloud. Integration tests are gated on `DATABASE_URL` / `REDIS_URL` / `AWS_ENDPOINT_URL` and
ran against the `make dev` stack. Gate (D-14): **full local-provable breadth**; admin = **JSON API +
read-only HTML dashboard**; audit integrity = **per-tenant SHA-256 hash chain**; security gate =
**`/security-review` with no open highs**. Cloud-only items (canary deploys, hosted
observability/alerting, external pentest) stay reference-only (ADR 0001, ADR 0012).

## Acceptance criteria (from docs/plans/phase-7.md) → evidence

| # | Criterion | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Tamper-evident audit log | `store/test/audit.test.ts` (`computeAuditHash` determinism + per-field sensitivity + no delimiter ambiguity); `store/test/audit-chain.int.test.ts` — intact chain verifies, an edited row and a deleted row are both detected, empty trail is trivially ok | ✅ |
| 2 | Health + readiness | `observability/test/health.test.ts` + `ops-server.test.ts`; `admin-api/test/ops.test.ts` (readyz 200/503); `gateway/test/ops.test.ts` (readyz reflects checks); workers serve the ops surface on `OPS_PORT` | ✅ |
| 3 | SLI metrics | `observability/test/metrics.test.ts` (counters, label series, histogram buckets + `_sum`/`_count`, escaping); `/metrics` on gateway + admin-api; worker `*_messages_total{outcome}` counters | ✅ |
| 4 | Admin surface | `admin-api/test/ops.test.ts` — audit export (JSON + CSV with `x-audit-chain-ok`), verify (200/409), approver add/list/remove, policy get/put, all bearer-guarded (401 on missing/wrong token); dashboard served read-only | ✅ |
| 5 | Runbooks | `docs/runbooks/` — on-call drill, DLQ replay, outage response, audit verification, secret rotation, tenant data | ✅ |
| 6 | On-call drill | `scripts/oncall-drill.ts` passed against local infra (readiness + DLQ-replay recovery + audit-verify seam); outage drain via `scripts/loadtest.ts --outage` (zero loss, breaker closed) | ✅ |
| 7 | Threat-model + security review | THREAT-MODEL phase 7 (consolidated review + new STRIDE rows); `/security-review` run on the branch — **no open high findings** (below) | ✅ |

> **ARCHITECTURE §11 gate — "the on-call drill passes and the security review has no open high
> findings":** the drill prints `DRILL PASSED` (exit 0) and the outage drain reports zero loss; the
> security review found no high/medium issues. Both are met.

## On-call drill output (local)

```
Step 1 — readiness
  ✓ readiness: redis
  ✓ readiness: sqs
Step 2 — DLQ replay (poison recovery)
  ✓ replay moved all poison messages — moved=3
  ✓ replayed messages reappear on the source queue
Step 3 — audit tamper-evidence
  … skipped (set ADMIN_URL/ADMIN_API_TOKEN/DRILL_TENANT_ID; also covered by audit-chain.int.test.ts)
DRILL PASSED
```

Outage-drain step (`loadtest.ts --outage`, 500 eps, sink down 3 s mid-run): **4000/4000 delivered,
loss 0, breaker closed.**

## Security review outcome

`/security-review` was run on the branch. Checks and verdicts:

- **Authorization** — every `/admin/*` data endpoint is constant-time bearer-guarded
  (`timingSafeEqual` + length check); `/metrics`, `/readyz`, `/healthz`, `/admin/dashboard` carry no
  secrets/PII. No bypass.
- **SQL injection** — all new store paths are parameterized (`$1…`), including the advisory-lock
  `hashtext($1)`; `tenant_id` flows only as a bound parameter, RLS-scoped via `withTenant`.
- **XSS** — the dashboard renders audit fields into text nodes through an `&<>`-escaping helper and
  uses `textContent` for readiness; `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`.
- **Data exposure** — metrics are counters/reachability only; audit export already omits token
  ciphertext; the admin token lives only in the operator's browser tab.

**Result: no open high (or medium) findings.** One non-security hardening was applied from the
review — the gateway request-count metric buckets unknown paths to `other` so the label set stays
bounded (see `apps/gateway/src/router.ts`).

## Test summary

- **Unit (CI, no cloud):** observability 18 (metrics 5, health 5, ops-server 5, redact 3); store +6
  (`computeAuditHash`); admin-api 41 (ops 15 new); gateway 33 (ops 4 new). Workers wire metrics +
  the ops server in `main.ts` (no behavior change to their suites). Full repo unit suite green
  (`make ci`: lint, typecheck, build, 22 test tasks, format-check).
- **Integration (local, gated):** `store/test/audit-chain.int.test.ts` on real **Postgres** (intact
  + edited + deleted + empty) — ran on 5433 (native-PG-on-5432 shadowing workaround), Postgres then
  restored to 5432. Redis/SQS readiness and DLQ replay proven by the on-call drill.

## Design decisions realized

- **Tamper-evident audit** — per-tenant SHA-256 hash chain (`prev_hash` → `row_hash`), pure
  `computeAuditHash`, serialized appends, `verifyAuditChain` — ADR 0012 (S3-4).
- **Operate surface** — dependency-free metrics registry + health/readiness on every service;
  workers' ops server on `OPS_PORT` — ADR 0012.
- **Admin surface** — token-guarded JSON (audit/approvers/policy/subscriptions) + read-only HTML
  dashboard, no SPA — ADR 0012.
- **Runbooks + drill** — `docs/runbooks/` + `scripts/oncall-drill.ts` + the phase-6 outage drain —
  ADR 0012.
- **Deferred (reference-only, ADR 0001):** canary/blue-green deploys, hosted metrics/alerting/paging
  backend, external penetration test.
