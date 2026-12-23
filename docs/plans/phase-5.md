# Phase 5 plan — Unfurl and deploy approvals

Status: **DONE (2026-12-22).** Built, tested, and validated — see
[docs/validation/phase-5.md](../validation/phase-5.md) and
[ADR 0010](../adr/0010-unfurl-and-deploy-approvals.md). Depends on phases 0–4. Gate decisions:
**D-10 = public-only + connect prompt** (unlinked users never see private content rendered via the
installation token), **D-11 = hold + expire with notice** (our gate sets its own expiry; never
auto-reject — GitHub documents no callback timeout, O-2/§10), and **approver model = a per-tenant /
per-environment configured approver list**, with an approver who may not be the requester
(separation of duties). Research gate **O-2 confirmed** first (RESEARCH §10/§11).

## Acceptance test (from ARCHITECTURE §11, phase 5)

> **Done when:** a gated deployment waits for a Slack approval and records who approved.

Concretely, phase 5 is done when automated tests prove:

1. **Gate → Slack request.** A `deployment_protection_rule` webhook creates a `deploy_approval`
   (pending, with `expires_at`) and posts an approval request — repo, environment, requester, ref —
   with Approve / Reject buttons to the subscribed channel; the message `ts` is recorded.
2. **Approve records who + calls GitHub.** An authorized approver's Approve calls GitHub's review
   endpoint (`state=approved`) via the **installation** token (GitHub Apps review their own rule),
   marks the record `approved` with `decided_by` + `decided_at`, writes an `audit_log` row, and
   updates the Slack message (buttons removed, result shown).
3. **Reject path.** Reject calls the endpoint with `state=rejected` and a comment, records, audits,
   and updates the message.
4. **Separation of duties.** The requester cannot approve their own deployment; a non-approver is
   refused; an unlinked clicker gets an ephemeral connect prompt. Every refusal is audited and no
   GitHub call is made.
5. **Timeout = hold + notice (D-11).** When `expires_at` passes with no decision, the record is
   marked `expired` and a Slack notice is posted; **no** GitHub reject is sent (GitHub keeps its own
   gate state).
6. **Unfurl as the linked user.** A pasted PR / issue / commit link from a GitHub-linked user
   unfurls with a compact card fetched via **that user's** token.
7. **Unfurl privacy (D-10).** An unlinked user gets unfurls for **public** repos only; a private (or
   not-found) link yields an ephemeral "connect GitHub to preview private links" prompt — never a
   card rendered via the installation token. Repeated pastes are de-duplicated by a short cache.

## Scope (only this)

- **`packages/core`** — URL parsing `parseGithubUrl` (pull / issue / commit / repo) and the deploy
  action contract (`DEPLOY_ACTION_IDS`, a button value that carries only the opaque `approvalId`, so
  nothing GitHub-authoritative is trusted from the client).
- **`packages/github-client`** —
  - a **reader** (`createGithubReader({ token?, fetch })`) with `getPullRequest` / `getIssue` /
    `getCommit`, usable with a user token, an installation token, or **no token** (public only);
  - `reviewDeployment(repo, runId, { environmentName, state, comment })` on the **installation**
    client → `POST …/actions/runs/{run_id}/deployment_protection_rule` (204; 403 →
    `GithubForbiddenError`).
- **`packages/slack-client`** — add `unfurl(channel, ts, unfurls)` → `chat.unfurl`.
- **`packages/store`** — migration `0005`: `deploy_approval` (pending/approved/rejected/expired,
  `expires_at`, `decided_by`, channel + ts, requester login, callback url) and `approver`
  (per-tenant, optional environment, slack user) — both RLS-scoped; repos + a pure SoD/authorization
  evaluator (`canApprove`) and an expiry selector.
- **Gateway** — route `link_shared` to the **interactive** queue (it is Slack-inbound; worker-actions
  owns all Slack-inbound processing — ADR 0010). `deployment_protection_rule` stays on notification.
- **`worker-notify`** (notification consumer) — on a `deployment_protection_rule` request, create the
  approval record and post the request message to channels subscribed to the repo for deployments.
- **`worker-actions`** (interactive consumer, all Slack-inbound) —
  - handle the deploy Approve / Reject `block_actions` (lookup by `approvalId`, authorize, call
    GitHub, record, audit, update message);
  - handle `link_shared` → the **unfurl** pipeline (resolve tenant + pasting user; linked → user
    token, unlinked → public-only with a connect prompt for private; `chat.unfurl`; Redis-cached);
  - a periodic **expiry sweep** (`sweepExpiredApprovals(now)`) — mark expired + Slack notice.
- **`packages/config`** — `DEPLOY_APPROVAL_WINDOW_SECONDS` (default, e.g. 3600).
- **Infra** — none new (no new queue, no new app).

## Interfaces (sketch)

```ts
// core
parseGithubUrl(url: string): GithubLink | undefined
//   GithubLink = { owner; repo; kind: 'pull'|'issue'|'commit'|'repo'; number?; sha? }
DEPLOY_ACTION_IDS = { approve: 'gh_deploy_approve', reject: 'gh_deploy_reject' }

// github-client
createGithubReader({ token?, fetch }): {
  getPullRequest(repo, n): Promise<RepoItem | 'not_found'>
  getIssue(repo, n): Promise<RepoItem | 'not_found'>
  getCommit(repo, sha): Promise<RepoItem | 'not_found'>
}  // 404 → 'not_found' (so unlinked/public probing is a value, not a throw)
reviewDeployment(repo, runId, { environmentName, state:'approved'|'rejected', comment }): Promise<void>

// store
deploy_approval: createApproval / getApproval / markDecided / listExpired(now) / markExpired
approver:        addApprover / removeApprover / listApprovers
canApprove({ approvers, environment, requesterLogin, actorLogin, actorSlackId }): Decision

// slack-client
unfurl(channel: string, ts: string, unfurls: Record<string, Blocks>): Promise<void>
```

## Tasks (tests-first per unit)

1. **core**: `parseGithubUrl` + deploy action ids + tests.
2. **github-client**: reader (`get*`, 404→`'not_found'`) + `reviewDeployment` (204, 403→error) + tests.
3. **slack-client**: `unfurl` + test.
4. **store**: migration `0005`; `deploy_approval` + `approver` repos; `canApprove`; expiry selector;
   integration test (RLS, create/decide/expire, approver add/list, `canApprove` cases).
5. **worker-notify**: deploy-request pipeline (extract → create approval → render + post) + tests.
6. **worker-actions**: deploy approve/reject handler (authorize → review → record → audit → update) +
   unlinked/non-approver/requester refusals; `link_shared` unfurl pipeline (linked / unlinked-public /
   private-prompt / cache); expiry sweep + notice. Unit tests over fakes for all.
7. **gateway**: route `link_shared` → interactive; test (enqueues interactive, not notification).
8. **config**: approval window.
9. **Docs**: ADR 0010; THREAT-MODEL phase 5; validation/phase-5; mark this plan DONE; reflect the
   routing change + component note in ARCHITECTURE.

## Testing

- **Unit (CI, no cloud):** URL parsing; reader 404 handling; `reviewDeployment` 204/403; `unfurl`;
  `canApprove` (requester-blocked, non-approver, environment scoping, ok); deploy request rendering;
  approve/reject + refusals; unfurl linked/unlinked/private/cache; expiry sweep; gateway routing.
- **Integration (local, gated on `DATABASE_URL`):** `deploy_approval` + `approver` RLS and lifecycle
  against real Postgres.

## Risks / watch-items

- **Permission boundary on unfurl (S1-5)** — never render private content via the installation token
  for an unlinked user; public-only + connect prompt (D-10). Covered by tests.
- **Gate state divergence (S2-5)** — never auto-reject on timeout; hold + notice (D-11). GitHub's gate
  keeps its own state; our record is authoritative only for our side.
- **Review auth** — the review call uses the **installation** token (the App reviews its own rule);
  the Slack approver identity is enforced + recorded by **us** and passed in the `comment`.
- **Double-decision / stale callback** — guard on the record's terminal state (idempotent send);
  GitHub single-use semantics undocumented (§10), so we never send twice.
- **Expiry mechanism** — a lightweight periodic sweep in worker-actions this phase; the durable
  scheduler is phase 6.

## ADRs this phase will add

- `0010-unfurl-and-deploy-approvals.md` (routing: link_shared→interactive/worker-actions; unfurl
  permission boundary; deploy approval identity/SoD/expiry; review via installation token).

## STOP

Gates confirmed: O-2 verified (RESEARCH §10), D-10 = public-only, D-11 = hold + notice, approver =
configured list + not-requester. Proceeding to build tests-first against this plan.
