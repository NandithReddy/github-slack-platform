# ADR 0008 — Platform API clients and rate-limit handling

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 3 (notifications)
- Resolves: REVIEW **S2-2** (ETag/304 accounting), **S2-4** (channel membership); ARCHITECTURE §7
  (rate limits); RESEARCH §8 (GitHub 304), §9 (Slack membership)

## Context

`worker-notify` calls Slack and GitHub under their rate limits. Both clients must be testable
without network, surface rate limiting so the worker can requeue, and respect the vendor facts
confirmed this phase: a GitHub `304` is free on the primary limit (RESEARCH §8), and the bot can
self-join only **public** Slack channels (RESEARCH §9).

## Decision

- **Injected `fetch`.** `@ghsp/slack-client` and `@ghsp/github-client` take a minimal `fetch` so
  every handler and the pipeline unit-test with fakes; `main.ts` passes Node's global `fetch`.
- **Slack client** implements only what notifications need: `chat.postMessage`, `chat.update`,
  `chat.postEphemeral`, `conversations.join`, and a `response_url` reply (which needs no bot token).
  It never reads channel history (RESEARCH §4a). Errors are typed:
  - `SlackRateLimitedError` (HTTP 429, carries `Retry-After`) → the worker sets `rateLimited` and the
    consumer requeues via `ChangeMessageVisibility`.
  - `SlackApiError` (`ok:false`); `isMembershipError` flags `not_in_channel` /
    `method_not_supported_for_channel_type` etc. On those, the pipeline self-joins a **public**
    channel and retries; a **private** channel it cannot join is skipped, and the invite prompt is
    surfaced at `/github subscribe` time (REVIEW S2-4).
- **GitHub client** mints a short-lived **installation access token** (App JWT →
  `POST /app/installations/{id}/access_tokens`, ~1 h) and **caches** it until shortly before expiry,
  then makes **conditional GETs** (`If-None-Match`). A `304` returns a "not modified" result and is
  free on the primary limit (RESEARCH §8). Tokens are treated as **opaque** strings of any length —
  never length-validated (RESEARCH §6). `GithubRateLimitedError` is raised on 429 or a 403 with
  `x-ratelimit-remaining: 0`, honoring `Retry-After`/`x-ratelimit-reset`.

## Consequences

- The pipeline requeues cleanly on a Slack 429 and never double-posts (the `thread_map` claim/commit
  from ADR 0007 makes reprocessing idempotent).
- Conditional GETs make state reconciliation cheap; phase 3 renders mostly from the webhook payload
  and treats a refetch as a seam (the client exists and is tested, wired on demand).
- Membership: subscribing to a public channel self-joins; a private channel requires a human
  `/invite`, prompted at subscribe time. Scope implication: the Slack manifest adds `channels:join`
  and keeps `chat:write.public`.
- Both clients are small and vendor-specific; no SDK dependency is pulled in, keeping the pinned-dep
  surface minimal. Secondary-limit accounting for 304s is undocumented (RESEARCH §8), so the worker
  still respects the 100-concurrent / points-per-minute ceilings when refetch is enabled.
