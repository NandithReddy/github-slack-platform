# Decisions needed from the owner

Each item has options and my recommendation. The architecture doc's §12 "open decisions" are
included, plus new ones raised by the review (`docs/REVIEW.md`) and research (`docs/RESEARCH.md`).
I will not assume answers. Items are ordered by when they block work.

Legend: **[§12]** = from the architecture doc's open-decisions list. **[NEW]** = raised by this
review.

---

## Blocks phase 0 (foundations)

### D-1. Cloud/compute target vs. local-only for now — [§12] + [NEW]
Architecture §9 targets AWS + Fargate. Your brief says this is a personal project, keep local
dev free, and do **not** create paid cloud resources without asking. REVIEW S2-6 notes the §9
stack (Aurora, ElastiCache, NAT, always-on Fargate) does **not** scale to zero.
- **Option A (recommended):** Build **local-only** on Docker Compose + LocalStack for all phases
  through at least phase 5. Treat the AWS stack as the documented *reference production* design,
  not something we provision. Revisit cloud when there's a reason to deploy.
- **Option B:** Provision a minimal, genuinely-scale-to-zero cloud dev env now (e.g. Neon
  Postgres + Upstash Redis + Lambda), priced and approved first.
- **Option C:** Full AWS reference stack as written (has real monthly cost).
- **My recommendation:** **A.** It satisfies the free-local constraint and still exercises the
  whole architecture via LocalStack (SQS, S3, DynamoDB, KMS, Secrets Manager all emulated).
- **Decision:**

### D-2. Keep the exact §9 tech choices, or substitute? — [NEW]
The stack (TypeScript/Node 22, Bolt, Octokit, SQS, Postgres, DynamoDB, Redis, Zod, Terraform,
Vitest) is sensible and I recommend keeping it. One sub-question: **monorepo tooling** —
- **Option A (recommended):** npm workspaces + TypeScript project references (no extra tool).
- **Option B:** pnpm workspaces (faster, stricter) + Turborepo for task running.
- **My recommendation:** **B** if you're comfortable with pnpm; otherwise **A**. Low stakes,
  reversible.
- **Decision:**

---

## Blocks phase 2 (install and linking)

### D-3. Slack distribution model — [§12]
Internal (single-workspace) app first, or public distribution (eventual Marketplace)?
- **This interacts with RESEARCH §4a:** a distributed **non-Marketplace** app with fresh installs
  is rate-limited to 1 req/min + 15 objects on `conversations.history`/`replies`. Internal
  (single-workspace) apps are exempt.
- **Option A (recommended for a personal demo):** **Internal app** on your personal workspace.
  Simplest, avoids the non-Marketplace history limits entirely, no Slack review.
- **Option B:** Build as a distributable app now (OAuth install flow, multi-workspace), accept the
  history/replies limits, defer Marketplace review. Best if the goal is to *demonstrate* the
  multi-tenant install flow (which is a headline feature, F1).
- **My recommendation:** The architecture's whole point is multi-tenant self-service install, so
  **B** better demonstrates the design — and the design already avoids reading channel history, so
  the limit doesn't bite. Choose **A** only if you'd rather keep it simple. Either way we **must
  not** add features that page channel history.
- **Decision:** **B — distributed** (2026-12-22). Build the multi-tenant OAuth install flow
  (per-workspace tokens); GitHub App set `public: true`. Constraint accepted: no feature may page
  channel history (RESEARCH §4a). Apps are registered in the owner's own accounts as dev instances.

### D-4. Data residency / compliance beyond SOC 2 — [§12]
- **Option A (recommended for personal project):** None beyond the SOC-2-aligned controls already
  in §6. No specific residency region.
- **Option B:** Name a regime (GDPR data-subject flows, region pinning, etc.).
- **My recommendation:** **A** for now; it's a demo on personal accounts.
- **Decision:** **GDPR + CCPA/CPRA as built features** (per-tenant/user data export + right-to-erasure,
  extending the uninstall purge) and a **region/data-residency config seam** (documented now, exercised
  when cloud is provisioned); controls documented. **HIPAA dropped** — no PHI in a GitHub–Slack tool,
  and it needs BAAs/a legal program code cannot deliver. No compliance *certification* is claimed. (2026-12-22)

### D-5. Message retention: content or metadata only — [§12]
Architecture default is **metadata only**.
- **My recommendation:** keep the **metadata-only** default (store IDs/`ts`, not message bodies);
  it's also the cheaper and lower-risk choice and aligns with RESEARCH §4a (we don't re-read
  Slack).
- **Decision (confirm default?):** **Confirmed — metadata only** (store IDs/`ts`, never message bodies). (2026-12-22)

### D-6. Slack OAuth token rotation — [NEW, RESEARCH O-5]
Enable Slack refresh-token rotation (more secure, more moving parts) or use long-lived bot
tokens?
- **My recommendation:** For a personal project, **long-lived bot tokens** (simpler); revisit if
  going to Marketplace. Low stakes.
- **Decision:** **Long-lived bot tokens** for now; revisit refresh-token rotation before any
  Marketplace listing. (2026-12-22)

---

## Blocks phase 3 (notifications)

### D-7. `chat.update` stale-overwrite protection — [NEW, REVIEW S1-4]
Confirm we add a **state version** to `thread_map` and refuse older writes (my recommendation).
This is an engineering decision I'll make unless you object — flagging because it changes the
data model slightly.
- **Decision (OK to proceed?):**

### D-8. Bot channel membership UX — [NEW, REVIEW S2-4]
When `/github subscribe` runs in a channel the bot isn't in:
- **Option A (recommended):** auto-join public channels (needs `channels:join` scope), prompt to
  invite for private channels.
- **Option B:** always require manual invite; show a clear error.
- **My recommendation:** **A** — better UX; the extra scope is low-risk.
- **Decision:**

---

## Blocks phase 4 (actions)

### D-9. Unlinked users — block or bot-authored — [§12]
Architecture default is **block** (ephemeral "connect GitHub" prompt).
- **My recommendation:** keep **block** — it preserves the "act as the human who clicked"
  security property and GitHub's own audit trail.
- **Decision:** **Block + connect prompt** (2026-12-22). An unlinked user's action is refused with
  an ephemeral "connect GitHub" link and the refusal is audit-logged; no bot-authored actions. Every
  action runs as the linked user's GitHub OAuth token so GitHub's permissions + audit apply.
  _Also for phase 4:_ build the full interaction surface — direct buttons (approve/merge/re-run)
  **and** the Comment **modal**, which implements the REVIEW S1-1 synchronous `views.open` fast path
  in the gateway (open with `trigger_id` before enqueue; process the submission in `worker-actions`).
- **Implemented:** phase 4 — ADR 0009, [validation](validation/phase-4.md).

---

## Blocks phase 5 (unfurl + deploy approvals)

### D-10. Unfurl of private links for unlinked users — [NEW, REVIEW S1-5]
- **Option A (recommended):** unlinked users get **public-only** unfurls; private content shows a
  "connect GitHub" prompt instead of a card. Prevents data exposure across the GitHub permission
  boundary.
- **Option B:** unfurl private content via the installation token for any workspace member (the
  current doc's fallback) — **I do not recommend this**; it can show private GitHub data to users
  who lack GitHub access.
- **My recommendation:** **A.**
- **Decision:** **A — public-only + connect prompt** (2026-12-22). Unlinked users get unfurls for
  **public** repos only; a private link shows an ephemeral "connect GitHub to preview private links"
  prompt instead of a card. The installation token is never used to render private content to a
  Slack user who may lack GitHub access. Linked users unfurl as themselves (their token's
  visibility). Implemented in phase 5 — see [validation](validation/phase-5.md).

### D-11. Deploy-approval timeout behavior — [NEW, REVIEW S2-5, RESEARCH O-2]
After verifying GitHub's gate semantics (O-2):
- **Option A (recommended):** on no response, **expire and notify**, leave the GitHub gate to its
  own behavior (don't auto-reject).
- **Option B:** auto-**reject** on timeout (architecture's current default).
- **My recommendation:** **A**, pending what O-2 shows about GitHub's required response.
- **Decision:** **A — hold + expire with notice** (2026-12-22). O-2 found GitHub documents **no**
  timeout for custom deployment-protection-rule callbacks and no auto-fail except on environment
  deletion, so our gate enforces **its own** expiry: when the configured window elapses we mark the
  request expired and post a Slack notice, and we do **not** send a reject — GitHub's gate keeps its
  own state. Timeout window is configurable. **Approver model:** a per-tenant/per-environment
  **configured approver list** (Slack users/groups), and an approver may not be the requester
  (separation of duties); approval runs as the approver's own GitHub token so GitHub's environment
  reviewer rules still apply underneath. Implemented in phase 5 — see
  [validation](validation/phase-5.md), [ADR 0010](adr/0010-unfurl-and-deploy-approvals.md).

---

## Blocks phase 6 (scale)

### D-12. Final scale numbers — [§12]
Replace the §1 design targets (500 installs / 20k users / 500 eps) with real numbers.
- **My recommendation for a personal demo:** scale the load test down to something provable on a
  laptop (e.g. **5 tenants, 50 eps burst**) and keep 500 eps as the *documented* production target.
- **Decision:** **Full 500 eps locally** (2026-12-22). The phase-6 load test drives the full
  **500 eps** burst against local Docker + LocalStack; the §1 design targets stand. Validation
  reports the measured p95 and states plainly where the local rig (LocalStack / a single laptop),
  rather than the design, is the bottleneck. Full breadth of mechanisms built this phase (rate
  limiting, coalescing, circuit breakers, per-tenant fairness, DLQ replay, durable scheduler,
  Redis-backed unfurl cache). Implemented in phase 6 — see [validation](validation/phase-6.md),
  [ADR 0011](adr/0011-scale-and-resilience.md).

---

## Blocks phase 7 (operate)

### D-14. Phase-7 scope, admin surface, audit integrity, security gate — [§11]
"Operate" (ARCHITECTURE §11) lists dashboards, alerts, runbooks, admin UI, audit export, canary
deploys, threat-model review and a penetration test — several of which are cloud/deployment concerns
that local-first (ADR 0001) keeps reference-only.
- **My recommendation:** build the full **local-provable** breadth; admin as a JSON **API + a
  read-only HTML dashboard** (no SPA); audit tamper-evidence as a **per-tenant SHA-256 hash chain**;
  and satisfy the security gate by running **`/security-review`** and clearing all highs. Defer
  canary deploys, a hosted metrics/alerting backend, and an external penetration test as
  reference-only.
- **Decision:** **All recommendations accepted** (2026-12-23). Full local-provable breadth; admin =
  JSON admin-api + one read-only HTML dashboard; audit = per-tenant SHA-256 hash chain + verifier;
  security gate = `/security-review` with no open highs. Canary deploys / hosted observability /
  external pentest stay reference-only (ADR 0001). Implemented in phase 7 — see
  [plan](plans/phase-7.md) (validation + ADR 0012 to follow).

---

## Later (after phase 5)

### D-13. Optional AI features — [§12]
PR summaries / failure explanations: in scope? Model provider?
- **My recommendation:** out of scope for v1; revisit after phase 5. If yes, default to the latest
  Claude model via the Claude API.
- **Decision:**

---

## Minimum set I need before I start phase 0 implementation
Only **D-1** and **D-2** block phase 0. Everything else can be answered at its phase gate. If you
answer D-1=A and D-2=(A or B), I can proceed to phase 0 immediately after you approve the plans.
