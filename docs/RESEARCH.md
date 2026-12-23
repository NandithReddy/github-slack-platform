# Vendor research log

Purpose: record **verified** Slack and GitHub behavior with links and dates, so the design and
code never rest on memory. Every claim is tagged with a confidence level and a source.

- **[PRIMARY]** — confirmed against the vendor's own documentation (api.slack.com /
  docs.slack.dev / docs.github.com), read this session.
- **[PRIMARY-ES]** — confirmed against GitHub docs, but the page read was a GitHub **Enterprise
  Server** mirror of the same article; wording matches the cloud docs but re-confirm the
  github.com page before relying on an exact figure.
- **[SECONDARY]** — third-party source only; treat as a lead to confirm, not as fact.
- **[OPEN]** — not yet verified; needed before the phase noted.

Research date for everything below: **2026-12-21**. Vendor behavior changes; re-verify before
each phase and note the date you checked.

---

## 1. Slack request signing (phase 1)

**[PRIMARY]** Slack signs requests with HMAC-SHA256. Build the base string as
`v0:{X-Slack-Request-Timestamp}:{raw request body}`, compute HMAC-SHA256 with the app **signing
secret**, hex-encode, prefix `v0=`, and constant-time compare against the `X-Slack-Signature`
header.
- Verify on the **raw bytes** before any parsing — re-encoding form/JSON changes the signature.
- **Replay window:** reject requests whose `X-Slack-Request-Timestamp` is more than **5 minutes**
  from server time.
- Official SDKs implement this (`slack_sdk.signature`, Bolt's built-in receiver), so prefer
  Bolt's receiver over hand-rolling.
- Source: Slack, "Verifying requests from Slack" — https://docs.slack.dev/authentication/verifying-requests-from-slack
- **Design impact:** matches §6 exactly. Confirm the body reaches the verifier unparsed (framework
  middleware must not consume/re-serialize it first).

## 2. Slack 3-second acknowledgement rule (phases 1, 4)

**[PRIMARY]** For slash commands and interactivity (buttons, modals, shortcuts), the app must
respond `200 OK` within **3 seconds** or the user sees a timeout error. Call `ack()` first, then
do slow work asynchronously (Bolt "lazy listeners" / your own queue).
- Follow-up after ack goes via `response_url` (slash commands and interactions) — Slack allows up
  to **5 responses within 30 minutes** to a `response_url`.
- `trigger_id` (for `views.open` modals) expires **~3 seconds** after the interaction → modal
  opens must happen synchronously (see REVIEW S1-1).
- Sources: Slack, "Handling user interaction" — https://docs.slack.dev/interactivity/handling-user-interaction ;
  Bolt acknowledge concept — https://docs.slack.dev/tools/bolt-js/concepts/acknowledge
- **Design impact:** confirms the p99 ack < 1s target as the right internal budget; confirms the
  modal fast-path problem in REVIEW S1-1.

## 3. Slack Events API retries and dedupe (phase 1)

**[PRIMARY]** (Confirmed against Slack's own Events API page, read **2026-12-22**:
https://docs.slack.dev/apis/events-api/ — section "Retries", "Responding to events",
"Failure limits", "Delayed events retry".) This upgrades the earlier [SECONDARY] note; the
third-party schedule matched Slack's docs.
- **Retry count/schedule:** "retrying a failed request up to _3 times_" — first "sent nearly
  immediately", second "after 1 minute", third "after 5 minutes". ("After a failure, we'll retry
  three times, backing off exponentially.")
- **3-second rule:** "Your app should respond to the event request with an HTTP 2xx _within three
  seconds_. If it does not, we'll consider the event delivery attempt failed." The
  `x-slack-retry-reason: http_timeout` is "Your server took longer than 3 seconds to respond".
- **Failure limits (auto-disable):** "When your application enters any combination of these
  failure conditions for more than _95% of delivery attempts_ within 60 minutes, your
  application's event subscriptions will be temporarily disabled" (owner emailed; re-enable is
  manual). "apps receiving less than 1,000 events per hour will not be automatically disabled."
- **Delayed Events (opt-in):** follows the 3 retries with "hourly retries for 24 hours"; "By
  default, we will not attempt to deliver an event that is more than two hours late." Opt out of
  retries per-response with header `x-slack-no-retry: 1`.
- **Dedupe fields:** body `event_id` ("A unique identifier for this specific event, globally
  unique across all workspaces"); headers `x-slack-retry-num` (1/2/3) and `x-slack-retry-reason`.
  **Caveat:** Slack's docs do **not** explicitly state that a retry carries the same `event_id`,
  nor give dedupe guidance. We still dedupe on `event_id` (established behavior); state-based
  rendering keeps any slip harmless. Phase 1 idempotency keys on `event_id` and treats
  `x-slack-retry-num > 0` as a retry signal.
- **Design impact:** gateway must ack < 3s (§4/§5) and dedupe on `event_id`; both already in place.
  `X-Slack-Retry-Num` can skip re-enqueue of an already-stored delivery.
- Source: Slack, "Events API" — https://docs.slack.dev/apis/events-api/ (read 2026-12-22).

## 4. Slack Web API rate limits (phases 3, 6)

**[PRIMARY]** Methods are grouped into tiers (Tier 1–4) plus a **Special** tier, per method, per
workspace. `chat.postMessage` is **Special tier**: roughly **1 message per second per channel**
with short bursts allowed, plus a workspace-wide ceiling. Honor the `Retry-After` header on every
`429`.
- Source: Slack, "Rate limits" — https://docs.slack.dev/apis/web-api/rate-limits
- **Design impact:** confirms §7's central constraint and the per-channel token bucket +
  coalescing strategy. Note: `chat.update` (used for edits/coalescing) also consumes Web API
  budget — coalescing reduces `postMessage` pressure but is not free.

### 4a. 2025 rate-limit change for non-Marketplace apps — **material finding** (phases 2, 3)

**[PRIMARY]** Slack changelog, "Rate limit changes for non-Marketplace apps" (published
**2025-05-29**):
- `conversations.history` and `conversations.replies` move **from Tier 3 to Tier 1** for
  commercially distributed apps **not** approved for the Slack Marketplace.
- New limit: **1 request per minute**, and the `limit` parameter max/default drops to **15
  objects per request**. (Marketplace/internal apps keep ~50+ req/min and up to 1,000 objects.)
- **Who is affected:** apps **created after 2025-05-29**, and **net-new installations** of
  existing unlisted apps. Verbatim: *"The new rate limits will not be applied to existing
  installations of unlisted, distributed applications published outside the Marketplace."* The
  FAQ: *"These rate limits will not impact existing installations of these apps."*
- **Correction to a circulating claim:** some third-party sites assert the limit reached existing
  installs on **2026-03-03**. The changelog **does not support this** — it names no March 2026
  date and no later update extending the limit to existing installs. Treat the March 2026 claim
  as unverified/false until a primary source says otherwise.
- Exemptions: Marketplace-approved apps and internal customer-built (single-workspace) apps.
- Source: https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps/
- **Design impact:** This platform is a distributed, non-Marketplace app with **fresh installs**,
  so it **will** hit 1 req/min + 15 objects on `conversations.history`/`replies`. Mitigation: the
  design already avoids reading channel history — it stores the Slack message `ts` in
  `thread_map` and edits by `ts`, and uses `chat.unfurl`. **Keep it that way:** do not design any
  feature that pages channel history. If one becomes necessary, it forces a Marketplace-approval
  or internal-app decision (see DECISIONS-NEEDED: Slack distribution). This also reinforces
  REVIEW S1-2/S1-4: thread_map must be authoritative because we cannot cheaply re-read Slack.

## 5. GitHub webhook signature validation (phase 1)

**[PRIMARY-ES]** Validate with the **`X-Hub-Signature-256`** header (HMAC-SHA256; the legacy
`X-Hub-Signature` is SHA-1, do not use). Compute `sha256=` + HMAC-SHA256(secret, raw payload),
timing-safe compare.
- The header is **absent** if the webhook has no secret configured → reject.
- Official test vector: secret `It's a Secret to Everybody`, payload `Hello, World!` →
  `sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17`. Use this as a unit
  test fixture.
- Process the payload as UTF-8; use the **raw** bytes before parsing.
- Source: GitHub, "Validating webhook deliveries" —
  https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
- **Design impact:** matches §6. The test vector gives us a deterministic phase-1 unit test.

## 6. GitHub App authentication and token lifetime (phases 1, 2, 3)

**[PRIMARY]** (Upgraded from [PRIMARY-ES]: confirmed against the **github.com** cloud docs, read
**2026-12-22**.) Flow: app-signed **JWT** (from the App private key) → `POST
/app/installations/{id}/access_tokens` → **installation access token**, which **expires after 1
hour** ("The installation access token will expire after 1 hour."). The token response includes
its expiry, permissions, and repo scope. Octokit regenerates installation tokens automatically on
expiry.
- **Token format change (confirmed; note for phase 1):** "Starting April 27, 2026, GitHub began a
  staged rollout of a stateless format" written as `ghs_APPID_JWT`. Verbatim warning: "If your
  application expects or relies on installation tokens being exactly 40 characters long, it may
  not handle this new token format correctly." → **Treat tokens as opaque strings of arbitrary
  length; never validate length.** (A per-request opt-in override header exists per a GitHub
  changelog, 2026-05-15 — not needed by this design.)
- Sources: GitHub, "Authenticating as a GitHub App installation" and "Generating an installation
  access token for a GitHub App" (github.com cloud docs, read 2026-12-22) —
  https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation
- **Design impact:** matches §6 ("installation tokens last 1 hour, minted on demand"). Add the
  opaque-token-length note to the `github-client` package so no code validates token length.

## 7. GitHub rate limits (phases 3, 6)

**[PRIMARY]** (github.com REST rate-limits page, read this session.)
- **Installation token, non-Enterprise-Cloud org:** base **5,000 requests/hour**, scaling with
  repos and users — *"Installations that have more than 20 repositories receive another 50
  requests per hour for each repository"*, and org installations *"receive another 50 requests
  per hour for each user"* beyond 20 users. **Cap: 12,500 requests/hour.** (The page does not
  state whether the repo and user increments stack.)
- **Installation on a GitHub Enterprise Cloud org:** **15,000 requests/hour**.
- **User-to-server token:** governed by the **authenticated user's** primary limit — **5,000/hour**
  (or 15,000/hour if the App is owned by a GHEC org). This budget is **shared** across the user's
  other apps/PATs.
- **Secondary (abuse) limits:** no more than **100 concurrent** requests (shared REST+GraphQL);
  **900 points/minute** for REST (most GETs = 1 point, most writes = 5 points); **80
  content-generating requests/minute and 500/hour**; **2,000 OAuth token requests/hour per app**;
  **90s CPU per 60s real time**. Subject to change; some costs undisclosed.
- **Status codes:** exceeding **either** a primary or secondary limit returns **403 or 429** with
  `x-ratelimit-remaining: 0` (primary) or a "secondary rate limit" message. Handling: respect
  `retry-after` if present; else wait until `x-ratelimit-reset`; else wait ≥ 1 minute, then
  exponential backoff. *"Continuing to make requests while you are rate limited may result in the
  banning of your integration."*
- Source: GitHub, "Rate limits for the REST API" —
  https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- **Design impact:** §7 says "per-installation hourly budget" and "serialize writes, back off on
  403/Retry-After" — correct, but note the client must handle **both 403 and 429** (not just 403)
  and must respect the **100 concurrent** ceiling. The 80/min content-generating limit bounds how
  fast a single user can merge/comment via Slack. Capacity math in §7 should account for the
  5,000/hr floor (~1.4 req/s) per busy installation (see REVIEW S2-2).

## 8. GitHub conditional requests and the primary rate limit (phase 3)

**[PRIMARY]** (GitHub, "Best practices for using the REST API", read **2026-12-22**; resolves O-1 /
REVIEW S2-2.) An **authenticated** conditional request (`If-None-Match` with a saved `ETag`, or
`If-Modified-Since` with `Last-Modified`) that returns **`304 Not Modified` does not count against
the primary rate limit**. Verbatim: *"If the data has not changed, you will receive a `304 Not
Modified` response, which does not count against your primary rate limit."* Conditions:
- The request **must** be authenticated (`Authorization` header); the saving only applies when the
  endpoint actually returns `304`.
- Conditional requests are for **GET** (unsafe methods not supported unless an endpoint documents it).
- **Secondary** (abuse) limits: the docs do **not** state whether a `304` counts against secondary
  limits — not inferred. Assume it may, and keep the 100-concurrent / points-per-minute ceilings.
- Source: https://docs.github.com/en/rest/guides/best-practices-for-using-the-rest-api
- **Design impact:** `worker-notify` prefers webhook-payload data, but when it must refetch current
  state (REVIEW S1-4 state reconciliation) it uses `If-None-Match` with an `ETag` cached in Redis
  keyed per resource. A `304` is effectively free on the primary budget, so state reconciliation is
  cheap; still serialize per-installation writes and respect 403/429 (§7).

## 9. Slack channel membership for posting (phase 3)

**[PRIMARY]** (Slack `conversations.join`, `conversations.invite`, `chat.postMessage` method pages,
read **2026-12-22**; resolves O-4 / REVIEW S2-4.)
- `conversations.join` requires bot scope **`channels:join`** (user-token variant `channels:write`).
  The method joins an **existing** conversation; it does **not** document support for **private**
  channels, and its error table lists `method_not_supported_for_channel_type`. Treat it as
  **public-channels-only**.
- **Private channels** cannot be self-joined by the bot: `conversations.invite` states the **calling
  user must already be a member**, so the bot must be **invited by a human**. `chat.postMessage` into
  a private channel works only when the app is already a member (`no_permission` / `not_in_channel`
  otherwise).
- `chat.postMessage` bot scope is **`chat:write`**; **`chat:write.public`** additionally lets the app
  post to **public** channels it has not joined (quote: *"to gain the ability to post in all public
  channels, request the `chat:write.public` scope"*). No equivalent exists for private channels.
- Sources: https://docs.slack.dev/reference/methods/conversations.join ,
  https://docs.slack.dev/reference/methods/conversations.invite ,
  https://docs.slack.dev/reference/methods/chat.postMessage
- **Design impact (S2-4):** On `/github subscribe`: if the target is a **public** channel, the bot
  self-joins with `conversations.join` (needs `channels:join`) or relies on `chat:write.public`; if
  it is a **private** channel the bot cannot join itself — detect non-membership
  (`channel_not_found` / `not_in_channel` on a probe or post) and reply ephemerally asking an admin to
  `/invite` the bot. Scope implication: add `channels:join` (and keep `chat:write.public`) to the
  Slack manifest. Reinforces §4a: never read channel history; `thread_map` stays authoritative.

---

## 10. GitHub deployment protection rules — custom gate callback (phase 5)

Verified 2026-12-22 against GitHub docs (REST "Review custom deployment protection rules for a
workflow run"; webhook events page `deployment_protection_rule`; "Managing environments"). This
resolves **O-2**.

- **Trigger + payload.** When a workflow run reaches an environment gated by a **custom deployment
  protection rule** supplied by a GitHub App, GitHub sends a `deployment_protection_rule` webhook.
  The payload carries `environment`, `event` (the triggering event), `deployment_callback_url` ("The
  URL to review the deployment protection rule."), `deployment` (the deploy request, may be null),
  `pull_requests`, and the standard `installation`/`repository`/`sender`. The app needs at least
  **read** on the "Deployments" repository permission (our manifest grants `deployments: write`).
- **Responding (verbatim).** Approve or reject with
  `POST /repos/{owner}/{repo}/actions/runs/{run_id}/deployment_protection_rule`. Body:
  `environment_name` (string, **required**), `state` (`approved` | `rejected`), `comment`
  ("Required when state is not provided"). Response is **204 No Content**. "GitHub Apps can only
  review their own custom deployment protection rules." (People/teams use a different endpoint,
  `.../pending_deployments`.) Requests pin `X-GitHub-Api-Version`.
- **Timeout / no-response.** **Not documented.** Neither the REST page nor the environments page
  states a maximum wait, a required-response window, or an auto-fail/auto-approve on no response for
  **custom** protection rules. The only documented automatic failure is **environment deletion**
  ("Any jobs currently waiting because of protection rules from the deleted environment will
  automatically fail"). The `wait_timer` is a different gate type (a fixed delay, not a callback
  timeout). **Implication:** a held callback can stay pending; our gate must set and enforce **its
  own** expiry and must not assume GitHub will time it out. This is why **D-11 = hold + expire with
  notice** (never auto-reject) is safe — it does not fight GitHub's gate state.
- **Idempotency of the response.** Single-use vs. repeatable is **not documented**; treat the
  callback as answer-once and make our send idempotent on our side (the `approval` record's terminal
  state guards against a double send).

## 11. Slack link unfurling for GitHub URLs (phase 5)

- `link_shared` events require the `links:read` scope and configured unfurl domains; the app replies
  with `chat.unfurl` (`links:write`). Our manifest already has `links:read`/`links:write` and
  subscribes `link_shared`.
- **Permission boundary (REVIEW S1-5 / D-10).** Unfurling must respect GitHub's visibility: a linked
  user is shown content their **own** token can see; an **unlinked** user is shown **public** repos
  only, with an ephemeral "connect GitHub" prompt for private links. The installation token is never
  used to render private content to a user who may lack GitHub access.
- Repeated pastes are de-duplicated with a short Redis cache keyed by the resolved resource.

## Open items to verify before the phase shown

| # | Question | Needed before | Status |
| --- | --- | --- | --- |
| O-1 | Does a GitHub `304 Not Modified` (conditional request with ETag/If-None-Match) count against the **primary** rate limit? (Decides how aggressively we can refetch — REVIEW S2-2.) | Phase 3 | **[CONFIRMED 2026-12-22]** — see §8. An **authenticated** conditional GET returning `304` does **not** count against the primary limit; secondary-limit treatment undocumented. |
| O-2 | GitHub **deployment protection rule** callback: required response window, and what happens on no response (stays pending vs. auto-fail). (REVIEW S2-5.) | Phase 5 | **[CONFIRMED 2026-12-22]** — see §10. Review endpoint + body confirmed; **no documented timeout** for custom-rule callbacks (the only documented auto-fail is environment deletion), so our gate enforces its own expiry (D-11 = hold + notice). |
| O-3 | Slack Events API exact **retry schedule** and Delayed-Events 24h behavior, from Slack's own Events API page. (RESEARCH §3 is third-party.) | Phase 1 sign-off | **[CONFIRMED 2026-12-22]** — see §3 (primary). Residual: `event_id` stability across retries not explicitly documented. |
| O-4 | Slack **`conversations.join`** scope needed for the bot to self-join public channels; confirm private channels require manual invite. (REVIEW S2-4.) | Phase 3 | **[CONFIRMED 2026-12-22]** — see §9. `conversations.join` needs bot scope `channels:join`, **public channels only**; private channels require a manual invite. `chat:write.public` posts to un-joined public channels. |
| O-5 | Slack **token rotation** (OAuth refresh tokens): opt-in mechanics and whether to enable. (REVIEW S3-2.) | Phase 2 | [OPEN] |
| O-6 | Confirm the current **github.com** (not Enterprise-Server) wording for GitHub App auth and token lifetime, and the new token-format rollout status. | Phase 1 | **[CONFIRMED 2026-12-22]** — see §6 (now primary). 1-hour lifetime; `ghs_APPID_JWT` rollout; tokens opaque. |
| O-7 | SQS **FIFO** per-message-group throughput and whether high-throughput FIFO mode is needed at 500 eps; LocalStack FIFO fidelity for local tests. (REVIEW S1-3.) | Phase 6 (design in phase 1) | **[RESOLVED 2026-12-22 — N/A]** The design uses **standard** queues + state reconciliation + a monotonic state-version guard (S1-3, ADR 0007), not FIFO, so per-message-group FIFO throughput does not apply. Ordering invariants are enforced by version, not the queue. Standard queues also sidestep LocalStack FIFO-fidelity concerns for the local load test. |

## Sources (quick list)

- Slack — Verifying requests: https://docs.slack.dev/authentication/verifying-requests-from-slack
- Slack — Handling user interaction (3s rule): https://docs.slack.dev/interactivity/handling-user-interaction
- Slack — Web API rate limits: https://docs.slack.dev/apis/web-api/rate-limits
- Slack — Non-Marketplace rate-limit change (2025-05-29): https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps/
- Slack — Bolt acknowledge: https://docs.slack.dev/tools/bolt-js/concepts/acknowledge
- Slack retries (third-party, to re-confirm): https://hookdeck.com/webhooks/slack/guide-duplicates-ordering-retries-timeouts
- GitHub — Validating webhook deliveries: https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
- GitHub — Authenticating as a GitHub App installation: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation
- GitHub — REST API rate limits: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- GitHub — Best practices for the REST API (conditional requests/304): https://docs.github.com/en/rest/guides/best-practices-for-using-the-rest-api
- Slack — conversations.join: https://docs.slack.dev/reference/methods/conversations.join
- Slack — chat.postMessage: https://docs.slack.dev/reference/methods/chat.postMessage
