# ADR 0002 — Event envelope v1

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Resolves: part of REVIEW **S1-4**, **S3-5**; ARCHITECTURE §9, §10

## Context

Every queued message carries an envelope (ARCHITECTURE §9). Phase 1 (ingestion) and every later
worker depend on this contract, so it is fixed in phase 0. The design review added two
requirements:

- **S3-5 / S1-4** — a monotonic version is needed so a stale `chat.update` cannot clobber newer
  state (full enforcement lands in phase 3, but the field must exist from phase 1).
- ARCHITECTURE §10 — the envelope is versioned so workers can accept the current and previous
  schema.

## Decision

`EventEnvelopeSchema` (in `@ghsp/core`) is the v1 contract:

| Field              | Type                         | Notes                                              |
| ------------------ | ---------------------------- | -------------------------------------------------- |
| `envelope_version` | literal `1`                  | schema version (§10)                               |
| `request_id`       | uuid                         | trace id across gateway → queue → worker (§8)      |
| `tenant_id`        | uuid \| null                 | null until tenant resolution (phase 2)             |
| `source`           | `github` \| `slack`          |                                                    |
| `type`             | dotted lower_snake string    | e.g. `pull_request.opened`                         |
| `delivery_id`      | string                       | idempotency key (GitHub delivery / Slack event id) |
| `resource_key`     | string                       | `pr:org/repo#123` — threads/coalesces events       |
| `received_at`      | ISO-8601 string              |                                                    |
| `payload_ref`      | string                       | `inline` or `s3://bucket/key`                      |
| `attempt`          | int ≥ 0                      | retry counter                                      |
| `state_version`    | int ≥ 0                      | monotonic; refuse older writes (S1-4)              |

- `buildEnvelope()` fills `request_id`, `received_at`, and defaults; `parseEnvelope()` /
  `safeParseEnvelope()` validate untrusted input.
- `resource_key` builders and a validator live alongside; the scheme for non-PR/issue events
  (check runs, workflow runs, deployments, releases) is finalized in phase 3 (REVIEW S3-6).

## Consequences

- Changes to this shape ripple into phase 1+, so they go through a new ADR and bump
  `envelope_version`.
- The envelope is store-agnostic: `payload_ref` lets large payloads live in S3 (REVIEW S1-6,
  resolved in phase 1's ADR 0004).
