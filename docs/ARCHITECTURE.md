
# GitHub–Slack enterprise integration: architecture

Dec 21, 2026 · Nandith Reddy

> This document is the approved design and the source of truth for the build. It was
> transcribed into the repo from the approved PDF (same date/author). Changes to the design
> are recorded as ADRs under `docs/adr/` and then reflected here.

## 1. Purpose, scope and targets

This platform connects GitHub organizations to Slack workspaces for thousands of users: it
delivers pull request, CI and deploy events into Slack, and lets people act on GitHub (review,
approve, merge, create issues) without leaving Slack. It is multi-tenant, event-driven and
built to run unattended.

### Goals

- Real-time GitHub notifications in Slack channels and threads, with one thread per pull
  request or issue.
- Actions from Slack: slash commands, message buttons, modals and message shortcuts.
- Link unfurling for GitHub URLs pasted into Slack.
- Deploy and release approvals in Slack, with an audit trail.
- Per-channel subscriptions and filters (repo, event type, branch, label).
- Self-service install for any Slack workspace and GitHub organization, with admin controls.

### Non-goals (version 1)

- Replacing the GitHub or Slack UI.
- GitHub Enterprise Server (on-prem) support. The design keeps the GitHub base URL
  configurable so it can be added later.
- Custom workflow builders and cross-tool automation.

### Design targets (assumptions to adjust, not measured figures)

| Dimension | Target |
| --- | --- |
| Workspaces / GitHub orgs | 500 installs |
| Active users | 20,000 |
| Peak inbound GitHub events | 500 per second (burst), 50 per second sustained |
| Slack interaction ack | p99 under 1 second (Slack's hard limit is 3 seconds) |
| Event to Slack message latency | p95 under 3 seconds |
| Availability | 99.9% monthly for ingestion and delivery |
| Event loss | None after the webhook is acknowledged (at-least-once delivery, idempotent processing) |

## 2. Requirements

The functional scope is eight capabilities; the non-functional requirements decide the
architecture.

### Functional requirements

| ID | Capability | Notes |
| --- | --- | --- |
| F1 | Install and connect | Slack OAuth install per workspace; GitHub App install per org; link a Slack user to a GitHub user |
| F2 | Subscriptions | `/github subscribe org/repo [events] [filters]` per channel; list, edit, remove |
| F3 | Event notifications | Pull requests, reviews, comments, issues, check runs, workflow runs, deployments, releases |
| F4 | Threading and updates | One Slack thread per PR or issue; edit the parent message as state changes (open, approved, merged) |
| F5 | Actions from Slack | Approve, request changes, comment, merge, assign reviewer, re-run a failed workflow |
| F6 | Unfurl | Rich preview for GitHub PR, issue and commit links |
| F7 | Deploy approvals | Gate GitHub deployment protection rules on a Slack approval, recorded with approver and time |
| F8 | Admin | Org-level policy: allowed repos, allowed actions, who may approve; audit export |

### Non-functional requirements

| Area | Requirement |
| --- | --- |
| Latency | Acknowledge every Slack and GitHub request fast; do all real work asynchronously |
| Delivery | At-least-once end to end, idempotent handlers, ordering preserved per pull request or issue |
| Isolation | A noisy tenant must not slow other tenants (per-tenant quotas and queue fairness) |
| Security | Least-privilege scopes, secrets in a managed vault, tenant data encrypted, full audit log |
| Resilience | Survive Slack or GitHub outages and rate limits without losing events |
| Operability | Every event traceable from webhook to Slack message by one ID |
| Cost | Scales to zero-ish at low volume; cost grows with events, not with idle capacity |

## 3. High-level architecture

The platform is one thin ingestion tier, a priority queue layer and three worker pools, backed
by three stores.

```
Acknowledge at the gateway, decouple through queues, deliver from workers

  Slack  ─────▶  Gateway (verify, deduplicate, enqueue, acknowledge)  ◀─────  GitHub
 (events,              │                                                     (webhooks)
  actions)             ▼
                 Queues: three priority queues, each with dead-letter
                   │            │              │
                   ▼            ▼              ▼
                Notify       Actions        Unfurl
               (to Slack)   (to GitHub)   (link cards)
                   │            │              │
                   ▼            ▼              ▼
                Postgres     DynamoDB        Redis
               (config,     (idempotency,  (rate limits,
                audit)      thread map)     token cache)

        Secrets, KMS and telemetry on every service
```

Requests are acknowledged at the gateway, queued, and processed by workers that call the
Slack and GitHub APIs under rate limits; the gateway and every worker read and write the
stores.

### Design principles

- **Acknowledge first, work later:** no business logic on the request path.
- **Queue everything** between ingestion and delivery, so outages and rate limits slow
  delivery but never lose events.
- **Idempotent, state-based handlers:** render messages from current state, so duplicates and
  reordering are harmless.
- **Tenant isolation at every layer:** data, quotas, queues and cache keys.
- **Stateless services;** all state in managed stores.

### Components

| Component | Responsibility | Scales on |
| --- | --- | --- |
| Gateway | Signature verification, idempotency check, tenant lookup, enqueue, return `200` | Request rate |
| Queues | Interactive, notification and bulk priority queues with dead-letter queues; per-resource ordering | Managed by SQS |
| Notify worker | GitHub event to Slack message: subscriptions, filters, rendering, threading, coalescing | Queue depth and message age |
| Actions worker | All Slack-inbound processing: `/github` slash commands, action buttons and modals to GitHub calls (identity, policy, audit), deploy approvals — sole consumer of the interactive queue | Queue depth (interactive queue) |
| Unfurl worker | Link previews for GitHub URLs | Queue depth |
| Admin API and UI | Installs, subscriptions, policy, audit export | Request rate (low) |
| Scheduler | Webhook redelivery, token refresh, uninstall cleanup, synthetic checks | Fixed |
| Policy engine (library) | Allowed repos, actions and approvers per tenant | In-process |
| Clients (libraries) | Slack and GitHub clients with limiter, retry, ETag cache, circuit breaker | In-process |

## 4. Core flows

Every flow has the same shape: verify and acknowledge fast at the gateway, queue the work,
process idempotently in a worker, call the other platform's API under a rate limit.

### Flow A: GitHub event to Slack message

1. GitHub sends `POST /github/webhook` (for example `pull_request.review_submitted`).
2. Gateway verifies `X-Hub-Signature-256` on the raw body, writes `X-GitHub-Delivery` to
   idempotency (conditional put; a duplicate returns `200` and stops), resolves the
   installation to a `tenant_id`, builds the envelope with a `request_id`, enqueues it, and
   returns `200`.
3. `worker-notify` loads matching `subscription` rows for the repo and event type and applies
   filters (branch, label, author).
4. For each match it fetches current state if the payload is not enough (conditional request
   with ETag), and renders Block Kit from current state.
5. It looks up `thread_map`. No entry: post the parent message and store the `ts`. Entry
   exists: edit the parent message and, if the event warrants it, post a threaded reply.
6. The Slack call goes through the per-channel and per-tenant limiter; a `429` re-queues the
   message after `Retry-After`.
7. Delivery state is recorded; failures retry with backoff, then dead-letter.

### Flow B: Slack action to GitHub

1. A user clicks Approve or Merge. Slack sends `POST /slack/interactions` with a `trigger_id`
   and a 3-second deadline.
2. Gateway verifies the Slack signature, enqueues on the interactive queue, and returns `200`
   immediately (or opens a modal directly when it must use the `trigger_id`).
3. `worker-actions` resolves the Slack user to a `user_link`. If none, it replies ephemerally
   with a link to connect GitHub.
4. It checks policy (allowed repo, allowed action, approver group), then calls GitHub with the
   user's token.
5. It writes the `audit_log` entry, updates the Slack message (disable buttons, show result),
   and replies through `response_url`.
6. A GitHub permission error is shown to the user in plain words; nothing is retried
   automatically for non-idempotent actions such as merge.

### Flow C: link unfurl

1. Slack sends a `link_shared` event for a GitHub URL; the gateway enqueues it on the **interactive**
   queue (it is Slack-inbound and user-facing — ADR 0010).
2. `worker-actions` (the sole Slack-inbound consumer; the standalone `worker-unfurl` of the component
   table is a deferred phase-6 split) parses the URL and fetches the pull request, issue or commit
   **as the linked user**; an **unlinked** user gets **public** repos only, with a "connect GitHub"
   prompt for private/not-found links — never the installation token (D-10, REVIEW S1-5). It then
   calls `chat.unfurl` with a compact card.
3. Results are cached for a short time to absorb repeated pastes (process-local now; Redis is the
   multi-instance backing — phase 6).

### Flow D: deploy approval

1. A workflow targets an environment with a deployment protection rule backed by this app;
   GitHub sends a `deployment_protection_rule` webhook.
2. The worker posts an approval request to the configured channel with Approve and Reject
   buttons, naming the requester, repository, ref and environment.
3. An approver clicks; Flow B checks that the approver is in the approver group and is not the
   requester.
4. The worker (`worker-actions`) calls GitHub to approve or reject the deployment with a comment,
   using the **installation** token (a GitHub App reviews its own rule; the Slack approver's
   identity is recorded by us and in the comment — ADR 0010, RESEARCH §10), writes the
   `deploy_approval` record, and updates the Slack message. The decision is **claimed** before the
   GitHub call so the review is sent at most once.
5. If nobody responds within the configured window, the request **expires with a Slack notice** and
   GitHub's gate is left to its own state — we do **not** auto-reject (D-11, REVIEW S2-5), since
   GitHub documents no callback timeout.

### Flow E: install and link

1. An admin installs the Slack app (OAuth); the callback stores the encrypted bot token and
   creates the `tenant`.
2. The admin installs the GitHub App on an organization; the `installation.created` webhook
   links the installation to the tenant (matched by a signed `state` carried through the
   install).
3. Each user runs `/github connect`, completes GitHub OAuth, and the callback stores the
   encrypted user token in `user_link`.

## 5. Data model and storage

Relational data (installs, links, subscriptions, policy) lives in PostgreSQL; high-write
key-value data (idempotency, thread mapping) lives in DynamoDB; hot caches and rate counters
live in Redis. Every row carries `tenant_id`, and one tenant is one Slack workspace linked to
one or more GitHub installations.

### PostgreSQL (system of record)

| Table | Key fields | Purpose |
| --- | --- | --- |
| `tenant` | `tenant_id`, `slack_team_id`, `plan`, `status` | One row per Slack workspace |
| `slack_installation` | `team_id`, `enterprise_id`, `bot_user_id`, `bot_token_ref`, `scopes` | Bot token reference (never the raw token) |
| `github_installation` | `installation_id`, `org_login`, `permissions`, `repo_selection`, `suspended_at` | GitHub App install per org |
| `user_link` | `tenant_id`, `slack_user_id`, `github_user_id`, `github_login`, `user_token_ref` | Maps a Slack user to a GitHub identity for actions |
| `subscription` | `id`, `tenant_id`, `channel_id`, `repo`, `event_types[]`, `filters` (JSONB), `enabled` | Which events go to which channel |
| `policy` | `tenant_id`, `allowed_repos[]`, `allowed_actions[]`, `approver_groups[]` | Admin controls |
| `approval` | `id`, `tenant_id`, `deployment_id`, `decision`, `approver_slack_user`, `decided_at` | Deploy approval record |
| `audit_log` | `id`, `tenant_id`, `actor`, `action`, `target`, `at`, `request_id` | Append-only; partitioned by month |

### DynamoDB (high-write, key-value)

| Table | Key | Purpose |
| --- | --- | --- |
| `idempotency` | `delivery_id` (GitHub `X-GitHub-Delivery` or Slack `event_id`) | Drop duplicate deliveries; TTL 7 days |
| `thread_map` | `tenant_id#resource_key` + `channel_id` | Maps `pr:org/repo#123` to the Slack message `ts` so updates edit the right message and replies thread correctly |
| `delivery_state` | `request_id` | Per-event status and attempt count for replay and debugging; TTL 30 days |

### Other stores

- **Redis:** installation and token cache, per-tenant rate counters, short-lived modal state.
- **S3:** raw webhook payloads (30 days) and the audit archive (per your retention policy),
  encrypted with KMS.
- **Secrets Manager plus KMS:** GitHub App private key, Slack signing secret, and
  envelope-encrypted per-tenant tokens.

### Rules

- Tokens are stored only as encrypted blobs or vault references, decrypted in memory for one
  call.
- Every query includes `tenant_id`; Postgres row-level security enforces it as a second barrier.
- Schema changes are forward-only migrations (expand, backfill, contract).

## 6. Security, tenancy and compliance

The security model rests on three rules: verify every inbound request, act with the least
privilege that works, and act as the human who clicked wherever GitHub allows it.

### Inbound verification

- **Slack:** verify the `X-Slack-Signature` HMAC over the raw body with the signing secret, and
  reject timestamps older than 5 minutes.
- **GitHub:** verify `X-Hub-Signature-256` with the webhook secret using a constant-time
  compare, on the raw body before any parsing.
- Reject unknown content types and bodies over a size cap at the edge.

### Identity and authorization

- GitHub App with minimal permissions (read pull requests, issues, checks, deployments; write
  only where an action needs it). Installation tokens last 1 hour and are minted on demand,
  never stored long term.
- User actions (approve, merge, comment) use the linked user's GitHub OAuth token
  (user-to-server), so GitHub's own permissions and audit apply. An unlinked user gets a link
  prompt, not a bot-authored action.
- Slack scopes limited to what the features use: `chat:write`, `commands`, `links:read`,
  `links:write`, `channels:read`, `users:read`, `im:write`.
- Policy engine checks every Slack-initiated action against the tenant `policy` table before
  calling GitHub.
- Deploy approvals: the requester cannot approve their own deployment; approver groups come
  from policy.

### Secrets and data protection

- Private keys and signing secrets in Secrets Manager; per-tenant tokens envelope-encrypted
  with KMS; rotate keys on a schedule.
- TLS 1.2 or later everywhere; encryption at rest on every store; no secrets in logs,
  environment dumps or error messages (redaction middleware).
- Store the minimum Slack and GitHub content: IDs and metadata, not message bodies, unless a
  feature needs them.

### Tenancy

- Logical isolation: `tenant_id` on every record, row-level security in Postgres,
  tenant-scoped cache keys.
- Per-tenant quotas on events, actions and API calls, enforced before work is queued.
- Optional later: dedicated stack per large customer using the same deployment code.

### Compliance and audit

- Append-only audit log of installs, links, policy changes, actions and approvals, exportable
  per tenant.
- Data deletion on uninstall (Slack `app_uninstalled`, GitHub `installation.deleted`): purge
  within a defined window.
- Align controls to SOC 2 from the start (access reviews, change management, logging); confirm
  any further regimes with your security team.
- Dependency scanning, SAST, container image scanning and signed builds in CI.

## 7. Scalability, reliability and rate limits

The design scales by keeping the ingestion path tiny and stateless, and moving all
variable-cost work behind a queue that workers drain at the speed Slack and GitHub allow.

### Scaling approach

- **Gateway:** stateless containers behind a load balancer, autoscaled on request rate and
  CPU. The only work is verify, deduplicate, enqueue, return `200`.
- **Queues:** one event queue per priority (interactive, notification, bulk) so a flood of CI
  events cannot delay a button click. Dead-letter queue on each.
- **Workers:** autoscaled on queue depth and message age, not CPU.
- **Ordering:** **standard** queues, not FIFO (ADR 0011, resolving O-7). Order is reconciled from a
  monotonic `state_version` per resource — the `thread_map` version guard makes an out-of-order or
  duplicated delivery idempotent at the Slack message — so no FIFO message group is needed.
- **Hot tenants:** per-tenant concurrency caps and token buckets so one organization cannot
  starve the rest (implemented in phase 6 — `@ghsp/resilience`, ADR 0011, REVIEW S2-1).

### Reliability patterns

- At-least-once delivery with idempotency: the delivery ID is written to the `idempotency`
  table with a conditional put before processing.
- Retries with exponential backoff and jitter; poison messages go to the dead-letter queue
  after a fixed attempt count, with an admin replay tool (`replayDeadLetters` + `replay-cli`,
  phase 6, ADR 0011).
- Circuit breakers per downstream (Slack Web API, GitHub API) so an outage backs work up in
  the queue instead of burning retries (implemented in phase 6 behind the backpressure gate on the
  notification posting path, ADR 0011).
- Graceful degradation: if Slack is down, events wait in the queue (retention set to days); if
  GitHub is down, Slack actions return a clear "try again" message.
- GitHub delivery recovery: a scheduled job lists failed webhook deliveries through the GitHub
  API and redelivers them. Scheduled jobs run on the durable scheduler (Postgres advisory leader
  lock) so a single instance runs each job (phase 6, ADR 0011); the delivery-recovery job itself is
  a registered seam.
- Multi-AZ everywhere; define recovery objectives (suggested: RPO under 5 minutes, RTO under 1
  hour) and rehearse restore from backup.

### Rate limits (the real scaling constraint)

| Limit | Handling |
| --- | --- |
| Slack `chat.postMessage` is about 1 message per second per channel | Per-channel token bucket in Redis; coalesce rapid events into one edited message; batch digests for noisy repos |
| Slack Web API tiers (per method, per workspace) | Per-tenant, per-method limiter; honor `Retry-After` on every `429` |
| GitHub installation tokens: per-installation hourly budget | Conditional requests with ETags; cache read results; prefer webhook payload data over extra API calls |
| GitHub secondary (abuse) limits | Serialize writes per installation; back off on `403` and `Retry-After` |

### Capacity check

At the 500 events per second burst target, the gateway needs only a few small containers; the
ceiling is Slack's per-channel message rate, which is why coalescing, threading and filtering
are core features rather than polish. Phase 6 implements the per-channel + per-tenant token buckets,
coalescing, concurrency caps and circuit breakers behind `@ghsp/resilience` (ADR 0011); the local
500 eps load test confirms the per-channel bucket is the governing factor, with p95 well under the
3 s target at realistic channel fan-out and zero loss through a simulated Slack outage
(docs/validation/phase-6.md).

## 8. Observability and operations

Every event gets a `request_id` at the gateway, carried through the queue, workers and
outbound calls, so one ID traces a GitHub webhook to the Slack message it produced.

### Telemetry

- **Logs:** structured JSON with `request_id`, `tenant_id`, `event_type`, outcome and duration;
  secrets redacted.
- **Metrics:** every service exposes `GET /metrics` in Prometheus text from an in-process registry
  (`@ghsp/observability` `createMetrics`, phase 7, ADR 0012); a hosted scrape target / dashboards are
  a deployment concern (ADR 0001). The OpenTelemetry seam remains for a backend when deployed.
- **Health:** `GET /healthz` (liveness) and `GET /readyz` (readiness over Postgres/Redis/SQS checks)
  on every service; workers serve these on `OPS_PORT` (phase 7).
- **Traces:** OpenTelemetry spans across gateway, queue, worker, Slack API and GitHub API.

### Service level indicators and alerts

| Indicator | Alert when |
| --- | --- |
| Gateway ack latency (p99) | Over 1 second for 5 minutes |
| Event-to-Slack latency (p95) | Over 3 seconds for 10 minutes |
| Queue message age (oldest) | Over 60 seconds on the interactive queue |
| Dead-letter queue depth | Greater than 0 |
| Slack or GitHub `429` rate | Sustained above a set percentage of calls |
| Signature verification failures | Spike (possible probing) |
| Error budget burn | Fast-burn on the 99.9% objective |

### Operations

- A read-only admin **dashboard** (`admin-api` `GET /admin/dashboard`) for health and a tenant's
  audit trail, plus token-guarded JSON endpoints for audit export/verify, approvers, policy and
  subscriptions (phase 7, ADR 0012). Hosted per-tenant/per-component dashboards remain a deployment
  concern.
- **Runbooks** (`docs/runbooks/`) for: the on-call drill, dead-letter replay, Slack/GitHub outage,
  audit verification, secret/key rotation, and tenant export/erase (phase 7).
- **Audit log is tamper-evident:** a per-tenant SHA-256 hash chain with a `verifyAuditChain` verifier
  and an admin verify endpoint (phase 7, ADR 0012, REVIEW S3-4).
- **On-call drill:** `scripts/oncall-drill.ts` (readiness + DLQ-replay recovery + audit verify) plus
  the `scripts/loadtest.ts --outage` drain; the gate is the drill passing and `/security-review`
  having no open high findings.
- On-call rotation with paging only for user-impacting alerts; everything else becomes a ticket.
- Feature flags for risky changes; **canary deploys with automatic rollback remain reference-only**
  (a deployment-pipeline concern, ADR 0001), as does an external penetration test.
- Synthetic check: a scheduled test event through the full path into a test channel.

## 9. Tech stack, repo structure and APIs

The stack is TypeScript on Node.js 22 for every service, on AWS, because the Slack Bolt and
GitHub Octokit libraries are first-class there. Swap the cloud pieces for your platform's
equivalents if you are not on AWS.

### Stack

| Layer | Choice | Reason |
| --- | --- | --- |
| Language and runtime | TypeScript, Node.js 22 | Official Slack and GitHub SDKs, strong typing for event schemas |
| Slack | `@slack/bolt` (HTTP receiver) | Signature verification, routing, OAuth install flow |
| GitHub | `@octokit/app`, `@octokit/webhooks`, `@octokit/auth-app` | App auth, typed webhook payloads |
| Compute | ECS on Fargate (gateway and workers) | No servers to manage, autoscaling on queue depth |
| Edge | Application Load Balancer, AWS WAF | TLS, rate limiting, basic filtering |
| Queues | Amazon SQS (standard and FIFO) with dead-letter queues | Managed, durable, per-group ordering |
| Relational | Aurora PostgreSQL | Config, policy, audit |
| Key-value | DynamoDB | Idempotency, thread map |
| Cache | ElastiCache Redis | Rate limiters, token cache |
| Secrets | Secrets Manager and KMS | Keys, per-tenant token encryption |
| Validation | Zod | Runtime schemas for every inbound payload |
| Observability | OpenTelemetry, structured logs | Vendor-neutral |
| Infrastructure as code | Terraform | Reviewed, repeatable environments |
| Testing | Vitest, Testcontainers, Playwright for admin UI | Unit, integration, end to end |

### Services

| Service | Responsibility |
| --- | --- |
| `gateway` | Receives Slack and GitHub requests; verify, deduplicate, enqueue; no business logic |
| `worker-notify` | Turns GitHub events into Slack messages (render, thread, coalesce) |
| `worker-actions` | Executes Slack-initiated actions against GitHub; policy checks; modals |
| `worker-unfurl` | Handles `link_shared` events |
| `admin-api` and `admin-ui` | Install management, subscriptions, policy, audit export |
| `scheduler` | Webhook redelivery, token refresh, uninstall cleanup, synthetic checks |

### Repository layout (monorepo)

```
github-slack-platform/
  apps/
    gateway/        # HTTP entrypoints, signature checks, enqueue
    worker-notify/  # event to Slack message pipeline
    worker-actions/ # Slack action to GitHub call
    worker-unfurl/
    admin-api/
    admin-ui/
    scheduler/
  packages/
    core/           # domain types, event envelope, policy engine
    slack-client/   # Web API wrapper: limiter, retries, Block Kit builders
    github-client/  # App auth, Octokit wrapper: ETag cache, retries
    store/          # Postgres, DynamoDB, Redis access, tenant scoping
    queue/          # SQS producer and consumer abstractions; DLQ replay
    redis/          # RedisLike surface over ioredis + in-memory fake (phase 6)
    resilience/     # token buckets, circuit breaker, concurrency cap, coalescer, scheduler, gate
    observability/  # logger, metrics, tracing, request_id
    config/         # typed env and secret loading
  infra/
    terraform/      # modules: network, data, compute, queues, observability
  docs/
    adr/            # architecture decision records
    runbooks/
  .github/workflows/ # CI and CD
```

### External endpoints

| Endpoint | Caller | Purpose |
| --- | --- | --- |
| `POST /slack/events` | Slack | Events API (`link_shared`, `app_uninstalled`, `app_home_opened`) |
| `POST /slack/commands` | Slack | Slash commands |
| `POST /slack/interactions` | Slack | Buttons, modals, shortcuts |
| `GET /slack/oauth/callback` | Browser | Slack install |
| `POST /github/webhook` | GitHub | All repository and deployment events |
| `GET /github/oauth/callback` | Browser | Link a Slack user to a GitHub user |
| `/admin/*` | Admin UI | Authenticated admin API |

### Internal event envelope (every queued message)

```json
{
  "request_id": "uuid",
  "tenant_id": "uuid",
  "source": "github | slack",
  "type": "pull_request.opened",
  "delivery_id": "external id for idempotency",
  "resource_key": "pr:org/repo#123",
  "received_at": "ISO-8601",
  "payload_ref": "s3://bucket/key or inline",
  "attempt": 0
}
```

## 10. Deployment, CI/CD and environments

Everything is code: Terraform defines the infrastructure, GitHub Actions builds and deploys it,
and every environment is created from the same modules.

### Environments

| Environment | Purpose | Slack and GitHub apps |
| --- | --- | --- |
| `local` | Developer machine; tunnel (ngrok or Cloudflare Tunnel) for webhooks; Docker Compose for Postgres, Redis, LocalStack | Personal dev Slack workspace and a dev GitHub App |
| `dev` | Shared integration environment, deploys on every merge to `main` | Dev apps |
| `staging` | Production-like, load tests and release candidates | Separate staging apps and workspace |
| `prod` | Customer traffic, multi-AZ | Production apps |

Use separate Slack and GitHub apps per environment so a test install can never reach
production data.

### CI/CD pipeline

1. **Pull request:** lint, type check, unit tests, dependency and secret scan, Terraform plan
   comment.
2. **Merge to `main`:** integration tests with Testcontainers, build container images, scan and
   sign them, push to the registry.
3. **Deploy to `dev`** automatically, then run smoke tests (a synthetic webhook through to a
   test channel).
4. **Promote to `staging`** on tag; run contract tests against Slack and GitHub payload fixtures
   and a load test at the burst target.
5. **Promote to `prod`** with manual approval, canary at 10% traffic, automatic rollback on
   error-rate or latency regression.

### Release safety

- Backward-compatible database migrations only; deploy code that tolerates both schemas, then
  migrate, then remove the old path.
- Event envelope is versioned; workers accept the current and previous version.
- Feature flags per tenant for new capabilities.
- Slack app manifest and GitHub App manifest kept in the repo and applied from CI so app
  configuration is reviewed like code.

### Network and infrastructure

- VPC with public subnets for the load balancer only; services and data in private subnets;
  VPC endpoints for AWS services.
- WAF in front of the load balancer; only the Slack and GitHub paths are public.
- Separate AWS accounts for `dev`, `staging` and `prod`; least-privilege IAM roles per service.

## 11. Phased build plan

Build in vertical slices so each phase runs end to end and can be demoed. Give Claude in VS
Code one phase at a time, with this document as context, and ask it to propose changes before
it deviates from the design.

1. **Phase 0, foundations.** Create the monorepo, shared packages (`core`, `config`,
   `observability`), Docker Compose (Postgres, Redis, LocalStack), CI for lint, types and tests.
   Register a dev Slack app and dev GitHub App from manifests. **Done when:** `make dev` starts
   everything and CI is green.
2. **Phase 1, ingestion and security.** Build `gateway` with Slack and GitHub signature
   verification, idempotency, the event envelope and SQS enqueue. **Done when:** a signed webhook
   is acknowledged in under 500 ms and duplicates are dropped; forged requests are rejected
   (tests prove both).
3. **Phase 2, install and linking.** Slack OAuth install, GitHub App install, token vault, user
   linking through GitHub OAuth, tenant tables with row-level security. **Done when:** a second
   test workspace installs and cannot read the first one's data.
4. **Phase 3, notifications.** `worker-notify`, subscriptions, `/github subscribe`, Block Kit
   rendering, thread map, message updates on state change. **Done when:** opening, approving and
   merging a pull request produces one threaded, updating Slack message.
5. **Phase 4, actions.** `worker-actions` with approve, comment, merge and re-run buttons,
   modals, policy checks and audit log. **Done when:** an action runs as the linked user, and an
   unauthorized one is refused and logged.
6. **Phase 5, unfurl and deploy approvals.** `worker-unfurl`; GitHub deployment protection rule
   flow with Slack approval and separation of duties. **Done when:** a gated deployment waits for
   a Slack approval and records who approved.
7. **Phase 6, scale and resilience.** Priority queues, per-tenant and per-channel rate limiting,
   coalescing, circuit breakers, dead-letter replay, scheduler jobs. **Done when:** the load test
   at 500 events per second shows p95 delivery under 3 seconds with no loss, and a simulated
   Slack outage drains cleanly afterward.
8. **Phase 7, operate.** Dashboards, alerts, runbooks, admin UI, audit export, canary deploys,
   threat-model review, penetration test. **Done when:** the on-call drill passes and the security
   review has no open high findings.

### How to work with Claude in VS Code

- Put this document in the repo as `docs/ARCHITECTURE.md` and add a short `CLAUDE.md` that
  points to it and lists the commands for build, test and lint.
- Start each session with: the phase, the packages in scope, and the acceptance test. Ask for a
  plan first, then code.
- Record each decision that changes the design as an ADR in `docs/adr/` and update this document.

## 12. Risks and open decisions

### Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Slack per-channel message rate (about 1 per second) | Notification delay in busy channels | Threading, coalescing into edited messages, digests, subscription filters |
| Duplicate or out-of-order webhooks | Wrong or repeated messages | Idempotency table, per-resource ordering, state-based rendering (render from current state, not from the event) |
| Token leak | Cross-tenant data exposure | Envelope encryption, short-lived installation tokens, redaction, row-level security, rotation runbook |
| GitHub or Slack API change or outage | Feature breakage or backlog | Pinned SDK versions, contract tests on payload fixtures, circuit breakers, queue retention |
| Noisy tenant | Degraded service for others | Per-tenant quotas and concurrency caps, separate priority queues |
| Over-broad GitHub permissions | Customer security rejection | Minimal permission set; request more only when a feature is enabled |
| Scope growth | Late delivery | Phase gates with acceptance tests; non-goals list |

### Open decisions (resolve before the phase shown)

- **Cloud and compute:** AWS with Fargate as written, or your company's standard (Azure, GCP,
  Kubernetes)? _Before phase 0._
- **Data residency** and compliance regimes beyond SOC 2. _Before phase 2._
- **Slack distribution:** internal app for one workspace first, or public distribution (Slack
  Marketplace review)? _Before phase 2._
- **Unlinked users:** block actions, or allow bot-authored actions with a visible label? Default
  in this design is to block. _Before phase 4._
- **Message retention:** store Slack message content or metadata only? Default is metadata only.
  _Before phase 3._
- **Final scale numbers** to replace the design targets in section 1. _Before phase 6._
- **Optional AI features** (pull request summaries, failure explanations): scope and model
  provider. _After phase 5._

### Sources

The design uses these vendor behaviors, which change over time; check the current documentation
before building: Slack request signing, Events API and Web API rate limits (api.slack.com),
GitHub App authentication, webhook delivery and rate limits (docs.github.com). No figures here
were looked up in this session, so confirm the rate-limit numbers against the official pages.
