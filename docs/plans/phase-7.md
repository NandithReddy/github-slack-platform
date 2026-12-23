# Phase 7 plan — Operate

Status: **DONE (2026-12-23).** Validated in [docs/validation/phase-7.md](../validation/phase-7.md): on-call drill passes and the security review has no open high findings. Depends on phases 0–6. Owner gate decisions
(D-14): **full local-provable breadth**; admin surface = **JSON admin-api + one read-only HTML
dashboard**; audit tamper-evidence = **per-tenant SHA-256 hash chain**; security gate = **run
`/security-review`, clear all highs**. Cloud-only operate items (canary deploys, a real
penetration test, a hosted metrics/alerting backend) stay **reference-only** per ADR 0001 and are
documented as deferred with rationale — they are not provable on a local laptop.

## Acceptance test (from ARCHITECTURE §11, phase 7)

> **Done when:** the on-call drill passes and the security review has no open high findings.

Concretely, phase 7 is done when:

1. **Tamper-evident audit log.** Every `audit_log` row is chained per tenant with a SHA-256
   `prev_hash` → `row_hash`; a `verifyAuditChain` detects any insert, edit, delete or reorder.
2. **Health + readiness.** Every service answers `GET /healthz` (liveness) and `GET /readyz`
   (readiness = its injected dependency checks: Postgres / Redis / SQS reachable). Workers gain a
   tiny health HTTP server.
3. **SLI metrics.** A dependency-free in-process metrics registry (counters + histograms, Prometheus
   text exposition at `GET /metrics`) records the ARCHITECTURE §8 SLIs: ingestion ack latency,
   events processed / failed, Slack/GitHub call outcomes, backpressure/breaker events.
4. **Admin surface.** Token-guarded JSON endpoints on `admin-api`: audit export (JSON + CSV) and
   chain verification; approver list/add/remove; policy get/put; subscription list. Plus one static
   read-only HTML **dashboard** page served by `admin-api` summarizing health, metrics and a tenant's
   audit trail.
5. **Runbooks.** `docs/runbooks/` covers the on-call drill, DLQ replay, secret/token rotation,
   Slack/GitHub outage response, tenant export/erase, and audit verification.
6. **On-call drill.** `scripts/oncall-drill.ts` runs a scripted drill end-to-end against local infra
   — poison message → DLQ → replay recovers; a simulated Slack outage drains cleanly; the audit
   chain verifies; readiness reports healthy — and exits non-zero on any failure.
7. **Threat-model review + security review.** A consolidated threat-model pass across all phases,
   and a `/security-review` run on the branch with **no open high findings** (fixed or triaged with
   rationale), recorded in validation.

## Scope (only this)

- **`packages/observability`** — `metrics` (registry + Prometheus text) and `health`
  (liveness/readiness over injected checks), both pure and unit-tested. No new runtime dependency.
- **`packages/store`** — migration `0006_audit_hash_chain` (adds `prev_hash`, `row_hash`, `at` is
  already present); `computeAuditHash` (pure); `appendAudit` chains per tenant (serialized via
  `SELECT … FOR UPDATE` of the tenant's latest row); `verifyAuditChain`; `listAudit` returns the
  hash columns. Integration-tested on Postgres.
- **`apps/admin-api`** — new token-guarded routes (audit export/verify, approvers, policy,
  subscriptions), `/healthz` + `/readyz` + `/metrics`, and `GET /admin/dashboard` (static HTML).
  Handlers remain pure over injected deps.
- **`apps/gateway`, `apps/worker-notify`, `apps/worker-actions`** — wire `/readyz` + `/metrics`
  (a small health server in the workers) and record a few key SLI metrics on their hot paths.
- **`scripts/oncall-drill.ts`** — the scripted drill (reuses the phase-6 harness pieces).
- **Docs** — ADR 0012; runbooks; consolidated THREAT-MODEL phase 7; validation/phase-7 (with the
  drill output + security-review outcome); reflect in ARCHITECTURE §8; mark this plan DONE.

## Interfaces (sketch)

```ts
// observability/metrics
createMetrics(): {
  counter(name, help): { inc(by?, labels?): void };
  histogram(name, help, buckets): { observe(v, labels?): void };
  renderProm(): string;
}
// observability/health
createHealth(checks: Record<string, () => Promise<boolean>>): {
  liveness(): { ok: true };
  readiness(): Promise<{ ok: boolean; checks: Record<string, boolean> }>;
}
// store/audit
computeAuditHash(prevHash: string, fields: AuditHashFields): string   // SHA-256 hex
verifyAuditChain(db, tenantId): Promise<{ ok: boolean; brokenAtId?: string; count: number }>
```

## Tasks (tests-first per unit)

1. **observability/metrics** — registry + Prom text (unit).
2. **observability/health** — liveness/readiness over injected checks (unit).
3. **store audit hash chain** — migration 0006, `computeAuditHash` (unit), `appendAudit` chaining +
   `verifyAuditChain` (integration incl. a tamper-detection case).
4. **admin-api endpoints** — audit export/verify, approvers, policy, subscriptions, health/metrics,
   dashboard (unit over fakes).
5. **service wiring** — `/readyz` + `/metrics` on gateway + admin-api; worker health server; SLI
   metrics on hot paths (unit where it has logic).
6. **scripts/oncall-drill.ts** — scripted drill; documented run.
7. **runbooks** — `docs/runbooks/*.md`.
8. **docs** — ADR 0012, THREAT-MODEL phase 7, validation/phase-7, ARCHITECTURE §8, plan DONE.
9. **security review** — `/security-review` on the branch; clear highs; record outcome.

## Testing

- **Unit (CI, no cloud):** metrics counters/histograms + Prom text; health readiness aggregation;
  `computeAuditHash` determinism + sensitivity; admin handlers (authz, export shapes, CSV, verify,
  approver/policy CRUD) over fakes; SLI recording where there is logic.
- **Integration (local, gated):** audit chain append + `verifyAuditChain` (clean + tampered) on real
  **Postgres**; readiness checks against real Postgres/Redis/SQS where wired.
- **Drill (scripted, local):** `scripts/oncall-drill.ts` end-to-end against `make dev` infra.

## Risks / watch-items

- **Audit chaining concurrency:** per-tenant chaining must serialize appends (lock the tenant's last
  row) or two concurrent actions race the chain; done inside `withTenant`'s transaction with
  `FOR UPDATE`. A gap in global `id` is fine — the chain follows `prev_hash`, not `id` contiguity.
- **Metrics without a backend:** local exposition is Prometheus text at `/metrics`; a hosted scrape
  target / dashboards / paging are deployment concerns (ADR 0001), documented, not built.
- **Dashboard scope:** read-only static HTML, no SPA/build step; it calls the JSON endpoints.
- **Security review may surface pre-existing highs:** the gate is no **open** highs — fix, or triage
  with a written rationale and a deferral note; do not silently ignore.

## ADRs this phase will add

- `0012-operate.md` (audit hash chain; metrics + health model; admin surface; runbooks + on-call
  drill; deferral of canary deploys / hosted observability / external pentest per ADR 0001).

## STOP

Gates confirmed (D-14): full local-provable breadth; admin = JSON API + read-only HTML dashboard;
audit = per-tenant SHA-256 hash chain; security gate = `/security-review` with no open highs.
Cloud-only items stay reference-only (ADR 0001). Proceeding to build tests-first against this plan.
