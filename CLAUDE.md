# CLAUDE.md

Guidance for working in this repository.

## What this is

A multi-tenant, event-driven platform connecting GitHub organizations to Slack workspaces:
GitHub events become Slack messages, and Slack actions call GitHub back. The approved design is
the source of truth — read it before making changes:

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — the design (source of truth).
- **[docs/RESEARCH.md](docs/RESEARCH.md)** — verified Slack/GitHub behavior (re-verify per phase).
- **[docs/REVIEW.md](docs/REVIEW.md)** — design review findings (S1/S2/S3).
- **[docs/DECISIONS-NEEDED.md](docs/DECISIONS-NEEDED.md)** — open owner decisions.
- **[docs/plans/](docs/plans/)** — per-phase plans. **[docs/adr/](docs/adr/)** — decisions as made.

## Commands

| Command          | What it does                                             |
| ---------------- | -------------------------------------------------------- |
| `make install`   | Install dependencies (pnpm).                             |
| `make dev`       | Start Postgres, Redis, LocalStack; health-check; bootstrap resources. |
| `make down`      | Stop local infra and remove volumes.                     |
| `make build`     | Build all packages (Turborepo).                          |
| `make typecheck` | Type-check all packages.                                 |
| `make lint`      | Lint all packages.                                       |
| `make test`      | Run unit tests (Vitest).                                 |
| `make ci`        | Full local CI sequence (lint, typecheck, build, test, format-check). |

Requires Node 22 (`.nvmrc`), pnpm 11, and Docker (for `make dev`).

## Layout

- `packages/` — shared libraries: `core` (event envelope), `config` (typed env), `observability`
  (logger, redaction, request-id, OTel). `apps/` — services (added from phase 1). `infra/` —
  Terraform (reference; local-first per ADR 0001). `manifests/` — Slack/GitHub app manifests.

## Conventions

- **Local-first (ADR 0001):** AWS is the reference design; develop against Docker Compose +
  LocalStack. Do not provision paid cloud without the owner's approval.
- **Pinned deps:** exact versions, no `^`/`~`.
- **Secrets:** never commit; never log (redaction lives in `@ghsp/observability`). `.env` is
  gitignored; only `.env.example` is committed.
- **Work phase by phase:** follow the plan for the current phase; record design changes as an ADR
  in `docs/adr/` and reflect them in ARCHITECTURE.md.
- **Strict TypeScript, ESM** (NodeNext): relative imports use the `.js` extension.
