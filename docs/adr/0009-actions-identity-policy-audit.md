# ADR 0009 — Actions: identity, policy, audit, and the modal fast path

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 4 (actions)
- Resolves: D-9 (act-as-user vs bot); REVIEW **S1-1** (synchronous `views.open`); ARCHITECTURE §4
  Flow B, §6 (identity + audit); DECISIONS-NEEDED D-9

## Context

Slack buttons and modals call GitHub back (approve / merge / comment / re-run). Three questions had
to be settled before building `worker-actions`: **whose identity** performs the mutation, **what is
allowed**, and **how the `trigger_id` 3-second rule** is reconciled with the platform's otherwise
strict ack-first rule.

## Decision

- **Act as the linked user (D-9).** Every mutation uses the Slack user's **own** GitHub OAuth token,
  resolved from `user_link` (`tenant_id`, `slack_user_id`) and decrypted via the KMS vault
  (ADR 0006). GitHub's own permissions and audit then apply. The bot token is **never** used as a
  fallback for a mutation. An **unlinked** user is refused with an ephemeral "connect GitHub" prompt
  and no GitHub call.
- **Per-tenant policy, permissive-when-unset.** A `policy` row (`allowed_repos`, `allowed_actions`;
  RLS-scoped) is consulted before acting. An **absent** policy, or an **empty** list, is permissive;
  a **non-empty** list is enforced (repo and action must both be members). This lets a tenant start
  open and tighten later without a migration.
- **Append-only audit.** Every attempt — `allowed`, `refused`, or `error` — writes one `audit_log`
  row (`actor`, `action`, `target`, `outcome`, `request_id`). Refusals (unlinked, policy, empty
  comment) and GitHub errors are logged, not just successes. Tamper-evidence (hash chain) stays a
  phase-7 concern (REVIEW S3-4).
- **Synchronous modal fast path in the gateway (S1-1).** The Comment button is the **one** deliberate
  exception to ack-first: a `trigger_id` expires ~3 s after the interaction, too soon to round-trip a
  worker. The gateway detects it (`interactionNeedsModal`), resolves the bot token, and calls
  `views.open` **on the request path**, then returns `200` **without enqueuing**. The modal's
  `private_metadata` carries the action target (repo + PR number + channel). Its submission arrives
  later as a separate `view_submission`, acked with an **empty 200** (which closes the modal) and
  **enqueued** for `worker-actions` to post the comment as the linked user. `resolveBotToken` and
  `openModal` are injected capabilities; when absent (e.g. in a minimal deploy) the gateway falls
  back to enqueuing the interaction.
- **One consumer for the interactive queue.** `worker-actions` owns all Slack-inbound processing:
  `block_actions`, `view_submission`, **and** the `/github` slash commands, which moved here from
  `worker-notify`. This avoids competing consumers splitting messages between two services;
  `worker-notify` now consumes only the notification queue.
- **Message feedback.** On success `worker-actions` does a lightweight `chat.update` (buttons
  removed, result shown) and an ephemeral `response_url` confirmation. The channel + message `ts`
  come from the **interaction payload** (the `ts` is unknown until the message is posted, so it is
  not baked into the button `value`). The authoritative re-render still follows from the resulting
  GitHub webhook via the notify pipeline (ADR 0007); the immediate update is a courtesy, and the
  minor race is accepted.
- **Shared action contract in `@ghsp/core`.** `ACTION_IDS`, the target codec
  (`encodeActionTarget`/`decodeActionTarget`), and the Comment modal view builder live in one place,
  used by the renderer (buttons), the gateway (modal open), and `worker-actions` (parse + execute).

## Consequences

- Mutations carry the real user's identity on GitHub — no shared-bot attribution, and GitHub
  enforces repository permissions for us (a 403 is surfaced in plain words, not worked around).
- Non-idempotent actions (merge) are **never auto-retried**; a failure is surfaced to the user.
- The gateway gains a Postgres + vault dependency (for `resolveBotToken`) and a Slack client, used
  only on the modal fast path; everything else there stays stateless and ack-first.
- The 3-second budget is spent on exactly one Slack call on the request path; it must stay that way
  (watch-item, measured in validation).
- Policy is coarse (repo + action) by design; richer rules (per-user, per-branch) are a later phase.
