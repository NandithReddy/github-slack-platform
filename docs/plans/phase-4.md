# Phase 4 plan — Actions (`worker-actions`)

Status: **DONE (2026-12-22).** Built, tested, and validated — see
[docs/validation/phase-4.md](../validation/phase-4.md) and
[ADR 0009](../adr/0009-actions-identity-policy-audit.md). Depends on phases 0–3. Gate decisions:
**D-9 = block + connect prompt** (unlinked users refused + logged; every action runs as the linked
user's GitHub token), and **full scope** — direct buttons (approve/merge/re-run) plus the Comment
**modal**, which implements the REVIEW **S1-1** synchronous `views.open` fast path in the gateway.
No new research gates (Slack 3-second rule RESEARCH §2; GitHub action APIs are standard REST).

## Acceptance test (from ARCHITECTURE §11, phase 4)

> **Done when:** an action runs as the linked user, and an unauthorized one is refused and logged.

Concretely, phase 4 is done when automated tests prove:

1. **Act as the linked user.** A button click resolves the Slack user → `user_link`, decrypts the
   user's GitHub token, and calls GitHub with **that** token (approve / merge / re-run / comment).
2. **Unlinked = blocked (D-9).** An unlinked user's click is refused with an ephemeral "connect
   GitHub" prompt and **no** GitHub call; the refusal is written to `audit_log`.
3. **Policy enforced.** An action on a repo/action not allowed by the tenant `policy` is refused and
   logged; an allowed one proceeds. (Empty policy = permissive; a set policy is enforced.)
4. **Audit log.** Every attempt — allowed or refused — writes an `audit_log` row (actor, action,
   target, outcome, request_id).
5. **GitHub errors surfaced.** A GitHub permission error (403) is shown to the user in plain words;
   non-idempotent actions (merge) are not auto-retried.
6. **Message feedback.** On success the Slack message is updated (buttons disabled / result shown)
   and the user gets a reply via `response_url`.
7. **Modal fast path (S1-1).** The Comment button opens a modal **synchronously in the gateway**
   (`views.open` with the `trigger_id`, before enqueue); the modal submission is processed by
   `worker-actions`, which posts the comment as the linked user.

## Scope (only this)

- **`apps/worker-actions`** (new): consumes the **interactive** queue; handles `block_actions`
  (approve/merge/re-run/comment) and `view_submission` (comment modal), plus the `/github` slash
  commands **moved here** from `worker-notify` (it owns all Slack-inbound processing now).
- **Gateway** (modified): implement `interactionNeedsModal` + the synchronous `views.open` fast path
  (S1-1) behind injected capabilities (`resolveBotToken`, `openModal`); direct actions enqueue as
  before; `view_submission` acks 200 (closes modal) then enqueues.
- **`packages/core`**: an **action contract** — `ACTION_IDS`, target encode/decode (repo + PR
  number + channel), and the Comment modal view builder (shared by gateway + worker-actions).
- **`packages/github-client`**: a **user-token action client** (`approvePullRequest`,
  `mergePullRequest`, `createIssueComment`, `rerunWorkflow`) with a typed `GithubForbiddenError`.
- **`packages/slack-client`**: add `openModal` (`views.open`).
- **`packages/store`**: migration `0004` — `policy` table (+ RLS) and a `request_id` column on
  `audit_log`; a policy repo + evaluator and an `appendAudit` writer.
- **`apps/worker-notify`**: stop consuming the interactive queue (notification only); the command
  handler moves to `worker-actions`.
- Button rendering: the PR message (`worker-notify` renderer) gains Approve / Merge / Comment
  buttons while the PR is open; removed once merged/closed.
- Docs: ADR 0009 (actions: identity, policy, audit, modal fast path), THREAT-MODEL phase-4 section,
  `docs/validation/phase-4.md`.

**Explicitly NOT in phase 4:** link unfurl (phase 5), deploy approvals + approver groups /
separation-of-duties (phase 5), per-tenant fairness / coalescing (phase 6), an admin UI. Re-run
buttons render only where a workflow run is in scope; assign-reviewer and other modals are deferred.

## Design decisions baked in

- **Act as the human (D-9, §6).** Actions always use the linked user's GitHub OAuth token; unlinked
  users are blocked with a connect prompt and the refusal is logged. No bot-authored mutations.
- **S1-1 modal fast path.** A modal-opening interaction calls `views.open` synchronously in the
  gateway within the 3-second `trigger_id` window, then returns 200; the heavy work is the later
  `view_submission`. This is the one deliberate exception to "no business logic on the request
  path" (recorded in ADR 0009), kept to a single Slack call and injected so the gateway core stays
  testable.
- **Policy: permissive-when-unset, enforced-when-set.** No `policy` row → allow (GitHub still
  enforces its own perms); a row with `allowed_repos` / `allowed_actions` → enforce. Audit either way.
- **Audit everything.** Allowed and refused attempts both append to `audit_log` with `request_id`.
- **No auto-retry for non-idempotent actions.** Merge failures surface to the user; they are not
  retried (ARCHITECTURE §4 Flow B step 6).

## Tasks, in order (each tests-first)

1. **Action contract** (`packages/core/actions.ts`): `ACTION_IDS`, `encode/decodeActionTarget`,
   `buildCommentModalView`. Unit tests (round-trip, modal shape).
2. **slack-client** `openModal(triggerId, view)` (views.open). Unit test.
3. **github-client** user-token actions + `GithubForbiddenError`. Unit tests over injected fetch
   (approve/merge/comment/re-run; 403 → forbidden).
4. **Policy + audit store** (`packages/store`): migration `0004`; `getPolicy`/`upsertPolicy`,
   `evaluatePolicy`, `appendAudit`. Integration test (RLS-scoped policy; audit row written).
5. **worker-actions interaction handler**: parse `block_actions` → resolve user_link → policy →
   GitHub as user → audit → Slack feedback; unlinked/denied → refuse + ephemeral + audit. Unit
   tests over fakes cover acceptance 1–6.
6. **Modal path**: gateway `interactionNeedsModal` + sync `views.open` (injected); worker-actions
   `view_submission` → create comment as user + audit + ephemeral confirm. Unit tests (gateway opens
   modal, no enqueue; submission creates comment) — acceptance 7.
7. **Move `/github` commands** into `worker-actions`; `worker-notify` consumes notification only.
8. **Buttons in the PR render** (`worker-notify`): add action buttons for open PRs; update tests.
9. **Docs**: ADR 0009, THREAT-MODEL phase-4, `docs/validation/phase-4.md`.

## Interfaces (sketch)

- core: `ACTION_IDS`, `encodeActionTarget(t)`, `decodeActionTarget(s)`, `buildCommentModalView(t)`
- slack: `openModal(triggerId, view): Promise<void>`
- github: `createGithubUserActions({ token, fetch }).approvePullRequest/mergePullRequest/createIssueComment/rerunWorkflow`
- store: `getPolicy`, `upsertPolicy`, `evaluatePolicy(policy, {repo, action})`, `appendAudit(db, entry)`
- worker-actions: `handleInteraction(payload, deps)`, `handleViewSubmission(payload, deps)`,
  `handleCommand(cmd, deps)` (moved)
- gateway: `interactionNeedsModal(payload)`, injected `resolveBotToken`, `openModal`

## Test strategy

- **Unit (CI, no cloud):** action codec + modal; slack `openModal`; github user actions (incl. 403);
  the interaction pipeline over fakes (linked→acts, unlinked→blocked+logged, policy denied→logged,
  GitHub 403→surfaced, success→message update); gateway modal open (no enqueue) vs direct enqueue.
- **Integration (local, gated):** policy RLS + `appendAudit` against real Postgres.

## Risks / watch-items

- **`trigger_id` 3-second expiry (S1-1)** — the gateway must open the modal on the request path; keep
  it to one Slack call; measure.
- **Acting as the user** — never fall back to the bot token for a mutation (D-9); unlinked = blocked.
- **Merge idempotency** — no auto-retry; surface the error.
- **Competing consumers** — only `worker-actions` consumes the interactive queue (commands moved
  there) so messages are not split between two services.

## ADRs this phase will add

- `0009-actions-identity-policy-audit.md`

## STOP

Gate D-9 confirmed (block + connect prompt) and full modal scope approved. Proceeding to build
tests-first against this plan.
