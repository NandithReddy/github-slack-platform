# github-slack-platform

A multi-tenant, event-driven platform that connects GitHub organizations to Slack workspaces: it
delivers pull request, CI and deploy events into Slack, and lets people act on GitHub (review,
approve, merge, create issues) without leaving Slack.

This repository is built in vertical phases. **All planned phases (0–7) are complete** — the
monorepo and shared packages, multi-tenant install with Postgres row-level security and an
encrypted token vault, notifications, Slack-initiated actions, unfurls and deploy approvals, scale
and resilience, and the operate surface (health/metrics, admin API, audit hash chain, runbooks).
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design, [docs/plans/](docs/plans/)
for the phase plans, [docs/validation/](docs/validation/) for per-phase acceptance evidence, and
[docs/adr/](docs/adr/) for decisions as made.

The reference production stack is AWS and remains documented, but development is **local-first**
(Docker Compose + LocalStack) and no paid cloud is provisioned without the owner's approval
(ADR 0001). A hosted deployment is the next step under discussion.

## Prerequisites

- Node 22 (see `.nvmrc`)
- pnpm 11 (`corepack enable` or install directly)
- Docker + Docker Compose (for local infrastructure)

## Quickstart

```bash
pnpm install          # or: make install
cp .env.example .env  # adjust if needed; .env is gitignored

make dev              # start Postgres, Redis, LocalStack; health-check; provision resources
make ci               # lint + typecheck + build + test + format-check
make down             # stop infra and remove volumes
```

Without Docker you can still run the build and tests:

```bash
pnpm run lint && pnpm run typecheck && pnpm run build && pnpm run test
```

## Layout

```
packages/
  core/           # event envelope + domain types (the contract workers build on)
  config/         # typed, validated environment loading
  observability/  # structured logger, secret redaction, request-id, OpenTelemetry,
                  #   metrics registry, health/readiness, ops HTTP server
  store/          # Postgres (config, policy, audit with row-level security; encrypted
                  #   token vault; per-tenant audit hash chain) + DynamoDB idempotency
                  #   + S3 raw-payload offload + leader lock
  queue/          # SQS producer, priority-queue names, consumer interface, dead-letter replay
  redis/          # RedisLike surface over ioredis + in-memory fake
  resilience/     # token-bucket rate limiting, circuit breaker, concurrency limiter,
                  #   coalescer, durable scheduler, backpressure gate
  github-client/  # Octokit wrapper (App auth, typed webhooks)
  slack-client/   # Slack / Bolt wrapper (signatures, Block Kit, OAuth install)
apps/
  gateway/        # verify + idempotency + envelope + enqueue; /healthz, /readyz, /metrics
  worker-notify/  # GitHub events -> threaded Slack messages (render, thread, coalesce, unfurl)
  worker-actions/ # Slack actions -> GitHub (identity, policy checks, modals, audit)
  admin-api/      # install/subscription/policy management, audit export + verify,
                  #   health/metrics, read-only dashboard
infra/terraform/  # reference production infra (local-first for now, ADR 0001)
manifests/        # Slack and GitHub app manifests (created manually in your accounts)
scripts/          # localstack-bootstrap, load test, on-call drill, health check
docs/             # architecture, research, review, decisions, plans, ADRs, runbooks, validation
```

## Local services

`make dev` brings up (via `docker-compose.yml`):

| Service    | Port | Purpose                                            |
| ---------- | ---- | -------------------------------------------------- |
| PostgreSQL | 5432 | config, policy, audit                              |
| Redis      | 6379 | rate limiters, caches                              |
| LocalStack | 4566 | SQS, S3, DynamoDB, KMS, Secrets Manager (emulated) |

`scripts/localstack-bootstrap.sh` provisions the queues, bucket, tables and KMS key described in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §5.

## Operations

Each service exposes `/healthz` (liveness), `/readyz` (dependency readiness) and `/metrics`
(Prometheus text); workers serve these on `OPS_PORT`. The admin API adds token-guarded audit
export/verify and a read-only dashboard. Operational procedures — on-call drill, DLQ replay,
outage response, audit verification, secret rotation, tenant data — live in
[docs/runbooks/](docs/runbooks/). Run the scripted on-call drill with
`node scripts/oncall-drill.ts` and the load test with `node scripts/loadtest.ts`.

## Status

All planned phases complete (0–7), each with acceptance evidence in
[docs/validation/](docs/validation/):

| Phase | Scope | Validation |
| ----- | ----- | ---------- |
| 0 | Foundations: monorepo, shared packages, local infra, CI | — |
| 1 | Ingestion & security (gateway) | [phase-1](docs/validation/phase-1.md) |
| 2 | Install & linking: OAuth, tenant tables, RLS, token vault | [phase-2](docs/validation/phase-2.md) |
| 3 | Notifications (worker-notify) | [phase-3](docs/validation/phase-3.md) |
| 4 | Actions (worker-actions) | [phase-4](docs/validation/phase-4.md) |
| 5 | Unfurl & deploy approvals | [phase-5](docs/validation/phase-5.md) |
| 6 | Scale & resilience | [phase-6](docs/validation/phase-6.md) |
| 7 | Operate: health/metrics, admin API, audit hash chain, runbooks | [phase-7](docs/validation/phase-7.md) |

Next: a hosted deployment (reference-only and deferred under ADR 0001 until priced and approved).
