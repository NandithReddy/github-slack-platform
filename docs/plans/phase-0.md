# Phase 0 plan — Foundations

Status: **DRAFT — awaiting owner approval. No application code until approved.**
Depends on decisions: **D-1** (cloud/local), **D-2** (monorepo tooling). See
`docs/DECISIONS-NEEDED.md`.

## Acceptance test (from ARCHITECTURE §11, phase 0)
> **Done when:** `make dev` starts everything and CI is green.

Concretely, phase 0 is done when:
1. `make dev` brings up Postgres, Redis, and LocalStack (SQS, S3, DynamoDB, KMS, Secrets Manager)
   via Docker Compose, and a health check confirms each is reachable.
2. `make build`, `make typecheck`, `make lint`, and `make test` all pass locally.
3. CI runs the same four steps plus dependency and secret scanning on every PR, and is green.
4. A dev Slack app and dev GitHub App exist, created **from manifests checked into the repo**
   (manifests reviewed like code), with secrets kept out of git.

## Scope (only this)
- Monorepo skeleton matching ARCHITECTURE §9 (apps/ + packages/ + infra/ + docs/).
- Three shared packages with real (minimal) content: `core`, `config`, `observability`.
- Local runtime: Docker Compose + LocalStack; a `make dev` / `make down` workflow.
- CI: lint, typecheck, unit test, dependency scan, secret scan.
- App manifests (Slack + GitHub) in the repo; `.env.example` documenting every variable.
- `CLAUDE.md` at repo root (short: summary, commands, conventions, pointer to ARCHITECTURE).

**Explicitly NOT in phase 0:** the gateway, any webhook handling, any Slack/GitHub API calls,
Terraform for real cloud, the workers. (Terraform module *stubs* only if D-1 ≠ local-only.)

## Tasks, in order
1. **Repo tooling** (D-2): root `package.json` with workspaces, `tsconfig.base.json` (strict),
   ESLint + Prettier, `.editorconfig`, `.nvmrc` (Node 22), `Makefile`. Pin all dependency
   versions (no `^`/`~`).
2. **`packages/config`:** typed env + secret loading. Zod schema for env; a `loadConfig()` that
   validates on boot and fails fast. Reads secrets from env locally; interface leaves room for
   Secrets Manager later. Document every var in `.env.example`.
3. **`packages/observability`:** structured JSON logger (pino), a `request_id` helper, OTel
   tracer/meter bootstrap (no-op exporter by default), and a **secret-redaction** serializer
   (never log tokens/signing secrets). Unit-tested redaction.
4. **`packages/core`:** domain types and the **event envelope** type + Zod schema (ARCHITECTURE
   §9), plus the enums for `source`/`type`/`resource_key` shape. No logic yet beyond
   envelope construction/validation helpers. (This is the contract phase 1 builds on.)
5. **Local infra:** `docker-compose.yml` (postgres:16, redis:7, localstack), a
   `scripts/localstack-bootstrap.sh` that creates the SQS queues, S3 bucket, DynamoDB tables and
   a KMS key, and a `scripts/health.sh`. Wire `make dev`/`make down`.
6. **CI:** `.github/workflows/ci.yml` — install, lint, typecheck, test, `npm audit`/osv-scanner,
   and a secret scanner (gitleaks). Cache deps. Runs on PR and push.
7. **App manifests:** `manifests/slack-app.dev.json` (or yaml) and `manifests/github-app.dev.yml`
   with the scopes from ARCHITECTURE §6. **Creating the apps in your accounts is a manual step
   you do** (I provide the manifests and instructions); I will not touch real Slack/GitHub.
8. **`CLAUDE.md`** + top-level `README.md` (how to run).

## Files to create (illustrative)
```
package.json  tsconfig.base.json  .eslintrc.cjs  .prettierrc  .editorconfig  .nvmrc  Makefile
.env.example  docker-compose.yml  CLAUDE.md  README.md
scripts/localstack-bootstrap.sh  scripts/health.sh
.github/workflows/ci.yml
manifests/slack-app.dev.json  manifests/github-app.dev.yml
packages/config/{package.json,tsconfig.json,src/index.ts,src/env.ts,test/env.test.ts}
packages/observability/{package.json,tsconfig.json,src/{index.ts,logger.ts,redact.ts,request-id.ts,otel.ts},test/redact.test.ts}
packages/core/{package.json,tsconfig.json,src/{index.ts,envelope.ts,types.ts},test/envelope.test.ts}
apps/.gitkeep   infra/terraform/.gitkeep   docs/adr/0001-*.md
```

## Interfaces (sketch, to be refined in review)
- `loadConfig(env = process.env): AppConfig` — throws on invalid/missing. `AppConfig` is a typed,
  frozen object.
- `createLogger({ service, requestId? }): Logger` — JSON out; redaction applied to a configurable
  key/pattern deny-list.
- `EventEnvelope` (Zod `z.infer`): the §9 shape; `buildEnvelope(partial): EventEnvelope` and
  `parseEnvelope(unknown): EventEnvelope`. **Includes a `state_version` field** per REVIEW S1-4/S3-5
  and an explicit `envelope_version` per ARCHITECTURE §10.

## Test strategy
- **Unit:** config validation (valid/invalid env), redaction (tokens never appear in output),
  envelope round-trip + rejection of malformed envelopes. Vitest.
- **Infra smoke:** `scripts/health.sh` asserts each container/LocalStack service answers; wired
  into `make dev` and a CI job that boots compose (or a lighter "localstack only" check if full
  compose in CI is too slow — decide in review).
- No contract tests yet (no vendor calls in phase 0).

## Risks / watch-items
- **LocalStack fidelity** (esp. SQS FIFO, KMS) — note any gaps; relevant to REVIEW S1-3 / O-7.
- **CI time** booting Docker Compose — may run infra smoke in a separate/optional job.
- **Secret hygiene** — `.env` gitignored; only `.env.example` committed; gitleaks guards it.
- Keep `core` envelope stable — phase 1 depends on it; changes there ripple.

## ADRs this phase will add
- `0001-tech-stack-and-local-first.md` — records D-1/D-2 outcomes and the local-first stance
  (REVIEW S2-6).
- `0002-event-envelope-v1.md` — the envelope shape incl. `state_version`/`envelope_version`.

## STOP
This is a plan only. **Awaiting your approval (and D-1, D-2) before writing any code.**
