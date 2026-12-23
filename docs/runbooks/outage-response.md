# Runbook: Slack / GitHub outage response

The platform is designed to **wait, not lose**: downstream failures open a circuit breaker, work
requeues (SQS retention is days), and it drains on recovery.

## Detect

- `GET /metrics` on the workers: `*_messages_total{outcome="requeued"}` climbing while
  `{outcome="processed"}` stalls.
- Rising queue depth / message age on the notification (Slack) or interactive (GitHub) paths.
- Breaker open (logged `backpressure; will requeue`).

## Slack outage

1. **Do nothing destructive.** The per-downstream breaker opens after repeated failures; while open
   the backpressure gate requeues posts with a bounded delay instead of hammering Slack.
2. Confirm events are **queuing, not dropping**: queue depth rises; DLQ does **not** (failures are
   requeues, not poison). At-least-once + the `state_version` guard make the eventual catch-up
   idempotent (one message per resource, not a backlog of edits — coalescing).
3. On recovery the breaker half-opens (one probe), then closes; the backlog drains. No action
   needed. If a specific channel is wedged, check membership (the bot must be in the channel).

## GitHub outage

1. Slack actions that call GitHub (merge/approve/comment, deploy review) return a clear retryable
   error to the user; the breaker protects GitHub the same way.
2. Deploy-approval **records** are unaffected — GitHub keeps its own gate state; our gate holds and,
   if it passes its window, expires with a Slack notice (never an auto-reject). See
   docs/adr/0010-unfurl-and-deploy-approvals.md.

## After recovery

- Verify zero loss: enqueued vs delivered should reconcile (the load-test harness demonstrates the
  drain; docs/validation/phase-6.md).
- If anything reached a DLQ, follow [dlq-replay.md](dlq-replay.md).
