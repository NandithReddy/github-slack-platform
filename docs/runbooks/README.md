# Runbooks

Operational procedures for GHSP (phase 7, operate). Local-first (ADR 0001): commands target the
`make dev` stack (Docker Compose + LocalStack). In a cloud deployment the same steps apply against
the managed Postgres / Redis / SQS and the running services.

| Runbook | When |
| --- | --- |
| [on-call-drill.md](on-call-drill.md) | Rehearse recovery; run before go-live and periodically. |
| [outage-response.md](outage-response.md) | Slack or GitHub is down / erroring. |
| [dlq-replay.md](dlq-replay.md) | Messages have piled up in a dead-letter queue. |
| [audit-verification.md](audit-verification.md) | Prove the audit log is untampered; investigate a break. |
| [secret-rotation.md](secret-rotation.md) | Rotate Slack/GitHub secrets or the KMS token key. |
| [tenant-data.md](tenant-data.md) | GDPR/CCPA export or erase for a tenant. |

## Health & metrics surface (all services)

- `GET /healthz` — liveness (process is up).
- `GET /readyz` — readiness; `503` when a dependency (Postgres/Redis/SQS) is unreachable.
- `GET /metrics` — Prometheus text exposition of the SLIs.
- `admin-api` also serves `GET /admin/dashboard` — a read-only page for health + a tenant's audit
  trail (paste the tenant id and admin bearer token).

The workers (`worker-notify`, `worker-actions`) serve the operate surface on `OPS_PORT` when set.
