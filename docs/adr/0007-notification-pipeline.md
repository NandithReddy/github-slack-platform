# ADR 0007 — Notification pipeline: atomic threading and state-version guard

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 3 (notifications)
- Resolves: REVIEW **S1-2** (thread_map first-post race), **S1-3** (FIFO vs. order-independence),
  **S1-4** (`chat.update` stale overwrite), **S3-6** (`resource_key` scheme); ARCHITECTURE §4 Flow A

## Context

`worker-notify` turns GitHub events into one threaded, updating Slack message per resource. Three
design tensions from the review must be settled in code:

1. Delivery is **at-least-once** (SQS) and the gateway dedupes *deliveries*, not *resources*. The
   "no entry → post the parent" check in Flow A is check-then-act, so two workers can post two
   parents for one PR (S1-2).
2. The design both claims "reordering is harmless" and pays for strict per-resource FIFO (S1-3).
3. `chat.update` is last-write-wins, so a stale render can clobber a newer one (S1-4).

Slack also cannot be cheaply re-read (RESEARCH §4a), so `thread_map` must be authoritative.

## Decision

### Standard queues + state reconciliation (S1-3)

Use **standard** (non-FIFO) queues for throughput. Workers render from the resource's **current
state**, and a **monotonic state version** (not queue ordering) decides what wins. FIFO message
groups are reserved for a genuine ordering invariant and are a phase-6 option, not used now.

### Atomic first-post via a conditional claim (S1-2)

`thread_map` lives in DynamoDB keyed `pk = tenant_id#resource_key` + `channel_id`. First-post is a
two-step claim:

1. `claimThread` does a conditional `PutItem` (`attribute_not_exists(pk)`, or an expired lease) that
   writes a `claiming` marker with a short **lease** (`CLAIM_LEASE_SECONDS`, 30 s). Only one worker
   wins; losers read the existing entry.
2. The winner posts the Slack parent, then `commitThread` writes the real `ts` and state version.

If the claimer crashes before committing, the lease expires and another worker re-claims. A loser
that finds a committed `ts` takes the update path; a loser that finds a still-`claiming` entry does
nothing (the winner will post).

### State-version guard on update (S1-4)

`thread_map` stores `state_version`. Before editing, `tryAdvanceVersion` advances it with a
conditional write (`state_version < :incoming`); only the winner edits. A stale (older) render fails
the condition and is skipped, so it can never overwrite a newer one. The version is the resource's
monotonic `updated_at`/`merged_at` (epoch ms), carried on the envelope's `state_version`.

### `resource_key` scheme (S3-6)

`resolveResourceKey` maps every event to a stable key (`packages/core`): PR/review → `pr:`,
issue/comment → `issue:`, check_run/workflow_run → the **associated PR's** `pr:` key when the
payload carries it (so checks thread under their PR) else a `checks:`/`workflow:` key,
deployment/release/push → their own keys, with a `repo:<org>/<repo>#<event>` last resort.

## Consequences

- **No duplicate parents** under at-least-once delivery (proven against real DynamoDB:
  `thread-map.int.test.ts` runs two concurrent claimers; exactly one wins).
- **No stale overwrite**: out-of-order events are refused by the version guard (unit + integration
  tested). Residual: a narrow window exists where a just-won higher version is refused if a lower
  version advanced-then-wrote first; acceptable for phase 3, revisited with coalescing in phase 6.
- A **first post that hits a Slack 429** holds its claim and waits out the lease before a retry
  posts (worst case `CLAIM_LEASE_SECONDS`). Acceptable given 429-on-first-post is rare; the
  per-channel limiter and coalescing in phase 6 reduce it.
- Rendering is a **pure function of state**, which is what makes `chat.update` and the tests
  deterministic. Workers prefer payload data and only refetch conditionally (ADR 0008, RESEARCH §8).
- `thread_map` stores only `ts` + version (D-5 metadata-only); message text is never persisted.
