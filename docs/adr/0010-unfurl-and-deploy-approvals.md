# ADR 0010 — Unfurl and deploy approvals

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 5 (unfurl + deploy approvals)
- Resolves: D-10 (unfurl permission boundary), D-11 (deploy-approval timeout), REVIEW **S1-5**,
  **S2-5**; RESEARCH §10 (deploy-rule callback, O-2), §11 (unfurl); ARCHITECTURE §4 Flow C/D

## Context

Phase 5 adds the two remaining inbound flows: unfurling GitHub links pasted in Slack (Flow C) and a
Slack approval gate for GitHub deployment protection rules (Flow D). Both cross the GitHub
permission boundary and needed decisions before building: whose visibility an unfurl uses, how the
gate behaves on no response, who may approve, and where these handlers live relative to the existing
one-consumer-per-queue model (phase 4, ADR 0009).

## Decision

### Routing — no new app, no new queue

- `link_shared` is **Slack-inbound** and user-facing, so the gateway routes it to the **interactive**
  queue, and **`worker-actions`** (the sole consumer of all Slack-inbound work since phase 4) runs
  the unfurl pipeline. This keeps the one-consumer-per-queue invariant — a separate `worker-unfurl`
  service + a fourth queue would be the only alternative, and it buys independent scaling we do not
  need yet. The architecture's distinct "Unfurl worker" becomes a **deferred** phase-6 split behind
  the same pipeline.
- The deploy **request** message (from the `deployment_protection_rule` webhook) is a
  GitHub-event → Slack-message transform, so it stays in **`worker-notify`** on the notification
  queue, like the rest of the notify pipeline. The Approve/Reject **buttons** are Slack interactions,
  handled by `worker-actions`.

### Unfurl permission boundary (D-10 / S1-5)

- A **linked** user's links are fetched with **their own** token (their GitHub visibility). An
  **unlinked** user gets **public** repos only (an unauthenticated read); a private or not-found link
  yields an ephemeral "connect GitHub to preview private links" prompt — **never** a card rendered
  via the installation token for someone who may lack GitHub access. 404 (which GitHub also returns
  for private resources the caller cannot see) is treated as "not visible", not an error.
- Repeated pastes are de-duplicated by a short TTL cache keyed on the resolved resource. This phase
  uses a process-local cache behind a `CacheStore` interface; a shared Redis cache (REDIS_URL) is the
  multi-instance backing and a trivial swap (phase 6).

### Deploy approvals (D-11, approver model, review identity)

- **Hold + expire with notice (D-11).** GitHub documents **no** timeout for custom deployment
  protection-rule callbacks (RESEARCH §10); a held callback can stay pending. So our gate sets its
  **own** `expires_at`; a periodic sweep marks an un-decided request `expired` and posts a Slack
  notice, and **never** sends a GitHub reject — GitHub keeps its own gate state. (The durable
  scheduler replaces the periodic sweep in phase 6.)
- **Configured approver list + separation of duties.** A per-tenant / per-environment `approver`
  list (environment `''` = all) decides who may approve; the gate is **fail-closed** (no approver
  configured ⇒ nobody can approve). An approver whose linked GitHub login equals the deployment's
  requester is refused (SoD). An unlinked clicker is refused with a connect prompt. Every attempt —
  allowed, refused, or error — writes an `audit_log` row (`deploy_approved` / `deploy_rejected`).
- **Review identity.** The review call —
  `POST /repos/{owner}/{repo}/actions/runs/{run_id}/deployment_protection_rule`,
  body `{ environment_name, state, comment }`, 204 — uses the **installation** token, because "GitHub
  Apps can only review their own custom deployment protection rules" (RESEARCH §10). The Slack
  approver's identity is enforced and recorded by **us** and passed in the `comment`; GitHub's own
  environment reviewer rules (people/teams) still apply underneath.
- **At-most-once review.** We **claim** the pending record (a conditional update that only succeeds
  from `pending`) before calling GitHub, so a double-click or concurrent worker sends the review at
  most once; on a GitHub failure the claim is rolled back to `pending` so the gate can be retried or
  expired. GitHub's single-use semantics for the callback are undocumented, so we never send twice.

## Consequences

- No new service or queue; `worker-actions` is "the Slack-inbound worker" (commands, interactions,
  unfurls), `worker-notify` is "the GitHub-event worker" (notifications, deploy requests).
- Unfurls respect GitHub's visibility; private data is never shown to a user who lacks access.
- A gated deployment waits for a Slack approval, records who approved, and never has its GitHub gate
  fought by our timeout — at the cost of leaving GitHub pending until acted on or the run is
  cancelled (acceptable; GitHub owns that state).
- The gateway and `worker-notify`/`worker-actions` gain small deploy/unfurl surfaces; the GitHub App
  needs `deployments: write` (already in the manifest), and the Slack app needs github.com registered
  as an unfurl domain (a manifest-schema gap, noted in the manifest).
- Deferred: a standalone unfurl worker + queue; a durable approval-expiry scheduler; Redis-backed
  unfurl cache; richer approver management UI (admin surface is phase 7).
