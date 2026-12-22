# github-slack-platform

A multi-tenant, event-driven platform that connects GitHub organizations to Slack workspaces: it
delivers pull request, CI and deploy events into Slack, and lets people act on GitHub (review,
approve, merge, create issues) without leaving Slack.

This repository is built in vertical phases. **Phase 0 (foundations)** and **Phase 1 (ingestion
and security)** are complete: the monorepo, shared packages, local infrastructure, CI, and the
`gateway` (signature verification, idempotency, event envelope, SQS enqueue). See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design and
[docs/plans/](docs/plans/) for the phase plans.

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
  observability/  # structured logger, secret redaction, request-id, OpenTelemetry
  store/          # DynamoDB idempotency + S3 raw-payload offload
  queue/          # SQS producer, priority-queue names, consumer interface
apps/
  gateway/        # verify + idempotency + envelope + enqueue (phase 1)
infra/terraform/  # reference production infra (local-first for now, ADR 0001)
manifests/        # Slack and GitHub app manifests (created manually in your accounts)
docs/             # architecture, research, review, decisions, plans, ADRs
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

## Status

Phase 0 and Phase 1 complete (see [docs/validation/phase-1.md](docs/validation/phase-1.md)).
Next: **Phase 2 — install and linking** (Slack/GitHub OAuth, tenant tables, row-level security).
