# ADR 0012 — Operate

- Status: Accepted
- Date: 2026-12-23
- Deciders: Nandith Reddy (owner)
- Phase: 7 (operate)
- Resolves: D-14 (phase-7 scope, admin surface, audit integrity, security gate), REVIEW **S3-4**
  (audit tamper-evidence); ARCHITECTURE §8 / §11

## Context

Phase 7 is the "operate" gate (ARCHITECTURE §11): dashboards, alerts, runbooks, admin UI, audit
export, canary deploys, threat-model review, penetration test — **done when the on-call drill passes
and the security review has no open high findings.** Several listed items are cloud/deployment
concerns that local-first (ADR 0001) keeps reference-only. The owner's gate (D-14) chose the full
**local-provable** breadth, a JSON admin API plus a read-only HTML dashboard, a per-tenant SHA-256
audit hash chain, and `/security-review` as the security gate.

## Decision

### Tamper-evident audit log (S3-4)

Each `audit_log` row is chained per tenant: it stores the previous row's hash (`prev_hash`) and its
own `row_hash = SHA-256(prev_hash ‖ canonicalFields)`. `computeAuditHash` is a **pure** function
(unit-tested); `appendAudit` serializes per-tenant appends with a transaction-scoped advisory lock
(`pg_advisory_xact_lock`) so concurrent actions cannot race the chain, and `verifyAuditChain` walks
oldest→newest recomputing each hash and checking each link. Any insert, edit, delete or reorder
breaks the chain. A hash chain in Postgres matches the SOC 2 intent without external WORM infra;
external write-once storage was considered and rejected as not locally provable (needs cloud).

### Health, readiness, metrics

- `createHealth(checks)` → `liveness()` (process up) and `readiness()` (all injected dependency
  checks pass; a throwing check is not-ready, never a crash). Services expose `/healthz` + `/readyz`;
  `/readyz` returns `503` when not ready, so a load balancer gates traffic correctly.
- `createMetrics()` → a **dependency-free** in-process registry (counters + histograms) with
  Prometheus text at `/metrics`. No client library is added. A hosted scrape target, dashboards and
  paging are deployment concerns (ADR 0001) — documented, not built.
- The queue-draining workers gain a tiny `createOpsServer` (health/readiness/metrics) started on
  `OPS_PORT` when set; the gateway and admin-api serve the same endpoints on their existing servers.

### Admin surface

Token-guarded JSON on `admin-api` (constant-time bearer, shared with the GDPR/CCPA endpoints): audit
export (JSON + CSV, with the chain verdict attached) and verify; approver list/add/remove; policy
get/put; subscription list. Plus one static, self-contained **read-only** HTML dashboard at
`/admin/dashboard` — no SPA, no build step; the operator pastes a tenant id + token and the page
calls the JSON endpoints client-side. A full `admin-ui` SPA was rejected as mostly UI scaffolding.

### Runbooks + on-call drill

`docs/runbooks/` covers the on-call drill, DLQ replay, outage response, audit verification, secret
rotation, and tenant export/erase. `scripts/oncall-drill.ts` runs readiness + DLQ-replay recovery +
(optional) audit verification and exits non-zero on failure; the Slack-outage drain is drill step 4
via the phase-6 `scripts/loadtest.ts --outage`.

### Security review gate

`/security-review` is run on the branch; the gate passes only when **no high findings are open**
(fixed, or triaged with a written rationale). Recorded in docs/validation/phase-7.md.

### Deferred (reference-only, ADR 0001)

- **Canary / blue-green deploys** — a deployment-pipeline concern; no cloud pipeline locally.
- **Hosted metrics/alerting backend + dashboards + paging** — the `/metrics` text surface is the
  local, testable contract; wiring a Prometheus/Grafana/pager stack is deployment.
- **External penetration test** — out of scope for a local demo; the automated security review plus
  the consolidated threat-model review stand in.

## Consequences

- The audit log is now provably tamper-evident end to end (append → verify → detect), with an
  operator path (dashboard + endpoint) and a runbook.
- Every service has a uniform health/readiness/metrics surface, so the on-call drill and any future
  orchestrator have real signals.
- The admin surface is small and read-mostly; writes are limited to approver add/remove and policy
  upsert (the store operations that already exist), keeping blast radius small.
- Deferred items are explicitly reference-only; nothing in this phase provisions paid cloud.

## Alternatives considered

- **External WORM audit storage** — more faithful to "write-once" but not locally provable; the
  hash chain gives equivalent tamper-evidence in the existing Postgres.
- **A metrics client library (prom-client)** — avoided to keep the pinned-dependency surface small;
  the hand-rolled registry is a few dozen lines and fully tested.
- **A full admin-ui SPA** — rejected; the cost is UI scaffolding, not platform value, for a demo.
