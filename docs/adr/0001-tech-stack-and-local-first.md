# ADR 0001 — Tech stack and local-first development

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Resolves: DECISIONS-NEEDED **D-1**, **D-2**; REVIEW **S2-6**

## Context

ARCHITECTURE.md §9 specifies the reference production stack (AWS: Fargate, Aurora, SQS,
DynamoDB, ElastiCache, KMS/Secrets Manager). The owner's constraint is a personal project with
free local development and no paid cloud resources without explicit approval. REVIEW S2-6 notes
that the §9 stack does not scale to zero (Aurora, Redis, NAT, always-on Fargate carry a baseline
cost).

Two decisions were open:

- **D-1** — where the platform runs for now.
- **D-2** — monorepo tooling.

## Decision

- **D-1 = A (local-only).** Build on Docker Compose + LocalStack (SQS, S3, DynamoDB, KMS,
  Secrets Manager emulated) through at least phase 5. The AWS stack in §9 remains the documented
  _reference production_ design; we do not provision cloud until there is a reason to deploy, and
  it will be priced and approved first.
- **D-2 = B (pnpm + Turborepo).** pnpm workspaces for dependency management and Turborepo for
  task running. The rest of the §9 stack (TypeScript/Node 22, Zod, Vitest, Bolt, Octokit) is
  kept as written.

## Consequences

- The whole architecture is still exercised locally via LocalStack; code targets AWS SDK clients
  with a configurable endpoint (`AWS_ENDPOINT_URL`).
- Dependency versions are pinned (no `^`/`~`) for reproducibility.
- When a cloud environment is needed, prefer a genuinely scale-to-zero variant (e.g. Aurora
  Serverless v2 / Neon, Upstash, Lambda) and record it in a follow-up ADR.
- Node 22 is the project standard (`.nvmrc`); newer local runtimes are allowed, CI pins 22.
