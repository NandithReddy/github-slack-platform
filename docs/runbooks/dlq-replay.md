# Runbook: dead-letter replay

A message that fails repeatedly lands in its priority's dead-letter queue
(`ghsp-<priority>-dlq`). Replay moves it back to the source queue for reprocessing after the
underlying cause is fixed.

## Diagnose

1. Check queue depth / message age (the `*_messages_total{outcome="failed"}` metric rising, or a
   `ghsp-*-dlq` with messages). In LocalStack:
   ```
   docker compose exec -T localstack awslocal sqs get-queue-attributes \
     --queue-url "$(docker compose exec -T localstack awslocal sqs get-queue-url \
       --queue-name ghsp-notification-dlq --query QueueUrl --output text)" \
     --attribute-names ApproximateNumberOfMessages
   ```
2. **Find the root cause first.** Replaying a poison message before the cause is fixed just sends it
   back to the DLQ. Inspect a message body and the worker logs for the failing `request_id`.

## Replay

Bounded replay via the CLI (built from `@ghsp/queue`):

```
node packages/queue/dist/replay-cli.js <interactive|notification|bulk> [max]
```

`max` defaults to 10. Replay is **send-before-delete** (at-least-once): a crash mid-move
re-delivers rather than loses. Start with a small `max`, confirm the source drains cleanly, then
replay the rest.

## Verify

- The DLQ depth drops; the source queue drains; `*_messages_total{outcome="processed"}` rises.
- No new arrivals in the DLQ (the cause is actually fixed).
