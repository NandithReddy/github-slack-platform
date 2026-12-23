# Runbook: on-call drill

Rehearse the recovery tools so they work when it matters (ARCHITECTURE §11 gate: "the on-call drill
passes"). Run against the local stack with `make dev` up.

## Steps 1–3: readiness, DLQ replay, audit chain

```
REDIS_URL=redis://127.0.0.1:6379 AWS_ENDPOINT_URL=http://127.0.0.1:4566 \
  node scripts/oncall-drill.ts
```

This checks Redis + SQS readiness, pushes poison messages to a DLQ and replays them, and (when
`ADMIN_URL` / `ADMIN_API_TOKEN` / `DRILL_TENANT_ID` are set) verifies a tenant's audit chain through
the admin-api. It prints `DRILL PASSED` and exits `0` only when every check passes.

To include the live audit-chain check, run admin-api, then:

```
ADMIN_URL=http://127.0.0.1:8081 ADMIN_API_TOKEN=<token> DRILL_TENANT_ID=<uuid> \
  REDIS_URL=redis://127.0.0.1:6379 AWS_ENDPOINT_URL=http://127.0.0.1:4566 \
  node scripts/oncall-drill.ts
```

## Step 4: Slack-outage drain

Prove events back up behind the breaker and drain cleanly on recovery, with no loss:

```
node scripts/loadtest.ts --eps 500 --duration 10 --tenants 50 --channels 24 --consumers 24 \
  --outage --outage-start 3 --outage-seconds 4
```

Pass when `loss: 0` and `breaker: closed` at the end. See docs/validation/phase-6.md for reference
numbers.

## Pass criteria

- `oncall-drill.ts` prints `DRILL PASSED` (exit 0).
- The outage drain reports zero loss and a closed breaker.
- Postgres readiness is green on `admin-api` `GET /readyz`.

If any step fails, follow the matching runbook (outage-response, dlq-replay, audit-verification).
