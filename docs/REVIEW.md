# Architecture review

Reviewer: lead engineer · Date: 2026-12-21 · Target: `docs/ARCHITECTURE.md` (v1, 2026-12-21)

## How to read this

This is a critical review of the approved design before any code is written. The design is
strong overall: acknowledge-first, queue-everything, idempotent state-based rendering, and
tenant isolation are the right bones for this problem. The findings below are where I think the
design is wrong, contradictory, under-specified, or resting on an unverified assumption.

Each finding has a **severity**, the **phase** it must be resolved by, and a recommendation.
Severity key:

- **S1 — Blocking:** a correctness or security problem, or an internal contradiction, that will
  produce bugs or data exposure if built as written. Resolve before the named phase.
- **S2 — Important:** a real gap or risk that needs a decision, but has a clear safe default.
- **S3 — Minor:** clarifications, missing-but-easy items, polish.

Vendor facts referenced here are verified in `docs/RESEARCH.md` (with links and dates). Open
questions for the owner are collected in `docs/DECISIONS-NEEDED.md`.

---

## S1 — Blocking

### S1-1. `trigger_id` for modals cannot survive the async hop (contradiction)
**Where:** §4 Flow B step 2, §3 "Acknowledge first, work later."
**Problem:** Slack `trigger_id`s expire ~3 seconds after the interaction and are required to
open a modal (`views.open`). The design says the gateway enqueues interactions and a worker
processes them, "or opens a modal directly when it must use the `trigger_id`." That exception is
load-bearing and under-specified: any interaction that opens a modal **must** call Slack
synchronously from the gateway, which violates the "no business logic on the request path"
principle. If a worker tries to open the modal after the queue hop, the `trigger_id` will
usually be dead.
**Why it matters:** Modals are listed in F5 (assign reviewer, deploy approval reasons, etc.).
Built as a pure async flow, they will intermittently fail with `expired_trigger_id`.
**Recommendation:** Define an explicit, bounded **synchronous fast path** in the gateway for
interactions that open a modal: verify signature → `views.open` with the trigger_id → return
`200`, then enqueue the heavy work. Keep it to the one Slack call. Record this as an ADR; it is a
deliberate, narrow exception to "ack first." **Resolve before phase 1** (gateway contract) even
though modals land in phase 4.

### S1-2. `thread_map` first-post is a race under at-least-once delivery
**Where:** §4 Flow A step 5, §7 "At-least-once delivery with idempotency."
**Problem:** The gateway's conditional put on `delivery_id` dedupes *deliveries*, but SQS is
at-least-once: the same message can be delivered to two workers (visibility-timeout expiry,
redelivery, or a GitHub event plus a retry with a new delivery id for the same resource).
"No entry: post the parent message and store the `ts`" is a check-then-act with no atomicity, so
two workers can both `chat.postMessage` and create two parent messages for one PR.
**Why it matters:** Duplicate parent messages break the "one thread per PR" guarantee (F4) and
the thread_map's uniqueness.
**Recommendation:** Make first-post atomic. Options: (a) conditional `PutItem` on
`thread_map` with `attribute_not_exists` to claim the slot *before* posting, then post and
update with the `ts`; handle the claim-but-crash case with a short lease/TTL; or (b) a
per-`resource_key` distributed lock in Redis around the post. Prefer (a). **Resolve in phase 1**
(idempotency semantics) and implement the thread part in phase 3.

### S1-3. "FIFO ordering" and "reordering is harmless" are in tension — pick one
**Where:** §3 principle 3, §7 "Ordering: partition by `tenant_id` + `resource_key` (FIFO message
group)."
**Problem:** The design simultaneously claims handlers render from current state so "duplicates
and reordering are harmless," *and* pays for strict per-resource FIFO ordering. These are
partly redundant. If rendering is genuinely order-independent (always refetch/trust latest
state), FIFO buys little and costs throughput and parallelism. If you actually depend on order
(e.g., to avoid a stale `chat.update` clobbering a newer one — see S1-4), then "reordering is
harmless" is false.
**Why it matters:** FIFO queues have throughput and latency characteristics that matter at the
500 eps target, and the choice drives the phase-1 envelope and queue abstraction.
**Recommendation:** Decide explicitly. My recommendation: use **standard** queues for throughput
plus **state-reconciliation on every handler** (refetch latest state before rendering, carry a
monotonic state version), and use FIFO message groups **only** where a true ordering invariant
exists. Capture in an ADR. **Resolve before phase 1** (it shapes the envelope and `queue`
package); the full implementation is phase 6.

### S1-4. `chat.update` has no optimistic concurrency — stale renders can clobber newer state
**Where:** §4 Flow A steps 4–5 ("render Block Kit from current state", "edit the parent
message").
**Problem:** Slack `chat.update` is last-write-wins. Under retries or any reordering, a worker
holding an older snapshot can overwrite the message *after* a newer snapshot already landed,
leaving the Slack message showing stale state (e.g., "open" after it was merged).
**Why it matters:** Directly defeats F4 ("edit the parent message as state changes").
**Recommendation:** Carry a monotonically increasing state version (e.g., GitHub
`updated_at`/node version) in `thread_map`; on update, refetch current state and refuse to write
an older version than the one last written. Pair with S1-3. **Resolve in phase 3**, but bake the
version field into the envelope/thread_map in phase 1.

### S1-5. Unfurl of private-repo links for unlinked users can leak GitHub data into Slack
**Where:** §4 Flow C step 2 ("as the linked user, or the installation if unlinked and the repo
is allowed").
**Problem:** Falling back to the **installation token** to unfurl when the pasting Slack user is
not GitHub-linked means a Slack user who has no (or no sufficient) GitHub access can be shown
private PR/issue/commit content, because the installation token's visibility is broader than the
user's. This crosses the GitHub permission boundary that the rest of the design is careful to
respect ("act as the human who clicked").
**Why it matters:** This is a data-exposure path, not just a policy nicety; it undercuts the
security model's own stated rule.
**Recommendation:** For unlinked users, unfurl **public** repos only; for private content, post
an ephemeral "connect GitHub to preview private links" prompt instead of rendering a card with
the installation token. Only use the installation token for content the Slack workspace is
unambiguously entitled to (public, or an admin-allowed repo with an explicit policy opt-in).
**Resolve before phase 5.** (Flag for the owner — listed in DECISIONS-NEEDED.)

### S1-6. Large GitHub payloads vs. SQS 256 KB vs. "ack first" on the gateway hot path
**Where:** §9 envelope `payload_ref: "s3://... or inline"`, §3 "Acknowledge first."
**Problem:** GitHub webhook payloads routinely exceed SQS's 256 KB message limit (large PRs,
pushes, check-suite payloads). The envelope anticipates this with `payload_ref` to S3, but
writing the raw body to S3 **before** returning `200` adds a network round-trip to the latency
budget the design is otherwise protecting (p99 ack < 1s is comfortable, but the principle is
"tiny" ingestion). Doing it *after* ack risks losing the payload if the process dies between
ack and persist.
**Why it matters:** Phase 1's acceptance test is "acknowledged in under 500 ms." The payload
persistence strategy decides whether that holds and whether "no loss after ack" holds.
**Recommendation:** Persist the raw body to a fast durable store on the path (S3, or DynamoDB
for <400 KB), *then* ack — the write is the durability boundary, so it belongs before the 200,
not after. Keep payloads inline in the SQS message when small (< ~200 KB) and use `payload_ref`
only when large (SQS extended-client pattern). Measure the S3 write against the 500 ms budget in
phase 1 and record the threshold. **Resolve in phase 1.**

---

## S2 — Important

### S2-1. Priority queues do not provide tenant fairness (requirement vs. mechanism gap)
**Where:** §2 Isolation ("per-tenant quotas and queue fairness"), §7 "one event queue per
priority."
**Problem:** Three priority queues (interactive/notification/bulk) separate *latency classes*,
not *tenants*. One noisy org floods the shared notification queue and delays every other tenant's
notifications. Per-tenant **outbound** token buckets throttle API calls but do not stop a noisy
tenant from monopolizing queue throughput and worker slots.
**Recommendation:** Add a real fairness mechanism: per-tenant concurrency caps enforced at the
worker (claim-and-bound), and/or shard the notification queue by a hash of `tenant_id`, and/or
admit-control at the gateway with per-tenant quotas (already promised in §6). Decide the
mechanism, not just the goal. **Resolve before phase 6**; keep the envelope ready for it in
phase 1.

### S2-2. ETag/conditional-request savings depend on a fact to verify
**Where:** §7 "Conditional requests with ETags; cache read results."
**Problem:** The capacity story leans on ETags. The strength of that lever depends on whether a
`304 Not Modified` is free against GitHub's primary rate limit. This must be verified against
current docs, not assumed. (See RESEARCH open items.)
**Recommendation:** Verify and record. If 304s are free, lean into aggressive conditional
fetching; if not, lean harder on using webhook payload data and avoid refetch. **Resolve before
phase 3.**

### S2-3. Row-level security + connection pooling is a classic leak
**Where:** §5/§6 "Postgres row-level security enforces it as a second barrier."
**Problem:** RLS needs a per-request tenant context (`SET app.tenant_id`). With a pooled
connection (Aurora/pgbouncer), a session-level `SET` leaks the previous request's tenant to the
next borrower. This can silently defeat the "second barrier" and even cross tenants.
**Recommendation:** Use `SET LOCAL` inside a transaction per request (or set the GUC via the
pool's per-checkout hook), and add a test that proves tenant A's connection cannot read tenant
B's rows after reuse. **Resolve in phase 2** (RLS acceptance test already exists: "second
workspace cannot read the first one's data" — extend it to cover pooling).

### S2-4. The bot cannot post to channels it has not joined (private especially)
**Where:** §4 Flow A, F2 subscriptions "per channel."
**Problem:** `chat.postMessage` to a channel requires the bot to be a member (always for private
channels; and for many workspace configs for public ones). Nothing in the flows covers how the
bot joins, or what `/github subscribe` does when the bot is not in the channel.
**Recommendation:** On `/github subscribe`, detect non-membership and prompt to invite the bot
(`conversations.join` works for public channels with `channels:manage`/`channels:join`; private
channels require a manual invite). Surface a clear error. **Resolve in phase 3**; note the scope
implication (may need `channels:join`).

### S2-5. Deploy-approval timeout must align with GitHub's own gate behavior
**Where:** §4 Flow D step 5 ("if nobody responds … the deployment is rejected").
**Problem:** GitHub deployment protection rules have their own pending/timeout semantics. A local
"reject on timeout" that fights GitHub's gate window can produce inconsistent states (Slack says
rejected; GitHub still pending, or vice versa). Also "reject on timeout" is a strong default —
some teams want "hold, don't reject."
**Recommendation:** Verify GitHub's deployment-protection-rule callback window and required
response semantics (RESEARCH open item), then make timeout behavior configurable with a safe
default (recommend **hold/expire with notice**, not auto-reject). **Resolve before phase 5.**
(Flag for owner.)

### S2-6. "Scales to zero-ish" is not true for this stack — and it collides with the budget constraint
**Where:** §2 Cost, §9 stack.
**Problem:** Aurora, ElastiCache Redis, NAT gateways, and always-warm ECS tasks do **not** scale
to zero. For the owner's stated constraint (personal project, keep local dev free, no paid cloud
without asking), the always-on baseline (Aurora + Redis + NAT + ALB) is the real monthly cost,
independent of event volume.
**Recommendation:** Keep everything in Docker Compose + LocalStack for local/dev (phase 0 already
does this). If/when a cloud env is needed, offer a genuinely-scale-to-zero variant (Aurora
Serverless v2 min-capacity or Neon, managed Redis free tier or Upstash, Lambda instead of
always-on Fargate) and price it before provisioning. Treat the §9 AWS stack as the *reference
production* target, not the dev target. **Decision needed from owner** (see DECISIONS-NEEDED).

### S2-7. Slack endpoint lifecycle events are unspecified
**Where:** §9 `POST /slack/events`.
**Problem:** Two required behaviors are not mentioned: the Events API **`url_verification`
challenge** (must echo `challenge` on endpoint registration) and **`app_uninstalled` /
`tokens_revoked`** handling (data purge, token invalidation). GitHub's **`ping`** event is
likewise unmentioned.
**Recommendation:** Handle `url_verification` and `ping` in the gateway from phase 1; wire
`app_uninstalled`/`installation.deleted` purge in phase 2 (data deletion is already a §6
requirement). **Resolve in phase 1 (challenges) and phase 2 (uninstall).**

---

## S3 — Minor / clarifications

- **S3-1. Idempotency TTL (7 days) vs. DLQ replay and GitHub redelivery.** A message replayed
  after the idempotency record expires will reprocess. Mostly harmless given state-based
  rendering, but it re-exposes S1-2. Note the interaction; keep thread_map authoritative.
- **S3-2. Slack token rotation.** Slack supports optional OAuth token rotation (refresh tokens).
  The design stores a bot token ref but does not mention rotation/refresh. Decide whether to
  enable it (more secure, more moving parts). Phase 2.
- **S3-3. Which queues are FIFO vs standard is not stated** (§9 says "standard and FIFO"). Tied
  to S1-3; make the mapping explicit in the `queue` package design. Phase 1/6.
- **S3-4. Audit tamper-evidence.** "Append-only" is enforced by convention; for SOC 2 consider
  write-once storage or a hash chain for the audit log. Phase 7.
- **S3-5. Message-render versioning.** The envelope is versioned (good); add an explicit message
  **content** version/state version field for S1-4. Phase 1.
- **S3-6. `resource_key` for non-PR/issue events.** Check runs, workflow runs, deployments, and
  releases need a defined `resource_key` scheme so they thread/coalesce correctly (e.g., attach
  check runs to their PR thread). Specify the mapping. Phase 3.
- **S3-7. Gateway behavior when SQS is unavailable.** If enqueue fails, return non-200 so the
  sender retries (Slack retries 3×; GitHub redelivers). Make this explicit and tested. Phase 1.
- **S3-8. Secret for GitHub webhook vs. Slack signing secret are per-app** — fine, but with
  separate apps per environment (§10) there are multiple secrets; config loading must select by
  environment. Phase 0/1.

---

## What's good (keep as-is)

- Acknowledge-first + queue-everything + idempotent state-based rendering is the correct spine.
- Verifying signatures on the **raw body before parsing**, constant-time compare, 5-minute
  timestamp window — all correct and matches current vendor guidance (see RESEARCH).
- User-to-server tokens for actions (GitHub's own authz + audit apply) is the right call and the
  single best security decision in the design.
- Separate Slack/GitHub apps per environment; manifests in the repo applied from CI.
- Tenant_id on every row + RLS as defense-in-depth (modulo the pooling caveat, S2-3).
- Phased, vertically-sliced build plan with concrete "done when" acceptance tests.

## Severity summary

| ID | Severity | Resolve before | Theme |
| --- | --- | --- | --- |
| S1-1 | Blocking | Phase 1 | Modal trigger_id needs a sync fast path |
| S1-2 | Blocking | Phase 1 (impl phase 3) | thread_map first-post race |
| S1-3 | Blocking | Phase 1 | FIFO vs. order-independence contradiction |
| S1-4 | Blocking | Phase 3 (field phase 1) | chat.update stale-overwrite |
| S1-5 | Blocking | Phase 5 | Unfurl private-data exposure |
| S1-6 | Blocking | Phase 1 | Large payloads vs. ack-first vs. 256 KB |
| S2-1 | Important | Phase 6 | Priority queues ≠ tenant fairness |
| S2-2 | Important | Phase 3 | Verify 304/ETag rate-limit accounting |
| S2-3 | Important | Phase 2 | RLS + connection pooling leak |
| S2-4 | Important | Phase 3 | Bot channel membership |
| S2-5 | Important | Phase 5 | Deploy-approval timeout vs. GitHub gate |
| S2-6 | Important | Before any cloud | "Scales to zero" vs. budget |
| S2-7 | Important | Phase 1/2 | Slack/GitHub lifecycle events |
