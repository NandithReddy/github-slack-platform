# ADR 0005 — Tenancy isolation (Postgres RLS) and signed install state

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 2 (multi-tenant install and token vault)
- Resolves: REVIEW **S2-3** (pooling + RLS), **S2-7** (uninstall purge); ARCHITECTURE §4 (tenancy),
  §5 (data model); DECISIONS-NEEDED **D-3** (distributed app), **D-4** (GDPR/CCPA + residency seam)

## Context

The platform is multi-tenant: one deployment serves many Slack workspaces and GitHub orgs. A single
Postgres holds every tenant's installations, user links and audit rows. A query bug or a leaked
connection context must never expose one tenant's rows to another. We also run the Slack/GitHub
apps as **distributed** (D-3), so install is a public OAuth flow — the callback must not be
forgeable into linking an attacker's workspace to a victim's GitHub org.

Two distinct problems:

1. **Row isolation at the database.** Application-level `WHERE tenant_id = ?` is one bug away from a
   cross-tenant leak. We want the database to enforce isolation even if a query forgets the filter.
2. **Install-flow integrity.** The OAuth `state` round-trips through the user's browser and the
   vendor; it is attacker-influenced. It must bind each step to a specific tenant/purpose, be
   tamper-evident, and expire.

## Decision

### Postgres Row-Level Security with a non-owner role

- Every tenant-scoped table (`tenant`, `slack_installation`, `github_installation`, `user_link`,
  `audit_log`) has RLS **enabled** with a policy keyed on
  `current_setting('app.tenant_id', true)::uuid` (migration `0002_rls`).
- Tenant-scoped work runs through `withTenant(pool, tenantId, fn)`, which opens a transaction and
  issues `SET LOCAL ROLE ghsp_app` + `set_config('app.tenant_id', tenantId, true)`. Both are
  `LOCAL`, so they reset at transaction end and **cannot leak across a pooled connection reuse**.
- `ghsp_app` is a **non-owner, NOLOGIN** role. This matters: a table's owner (and superusers) bypass
  RLS by default, so running tenant queries as the owner would silently defeat the policies.
  Dropping to `ghsp_app` makes the policies actually apply.
- The **owner/admin connection** (the pool's default role) keeps RLS-bypass and is used only for
  install, migrations and privileged admin/erase operations — never for tenant-scoped reads.

### Signed, expiring install `state`

- `state = base64url(JSON{...claims, nonce, exp}) + "." + HMAC-SHA256(body, STATE_SECRET)`
  (`apps/admin-api/src/state.ts`).
- Each step carries a `purpose` claim (`slack_install` → `github_setup` → `github_user`) and the
  handler rejects a token whose purpose does not match the step. Later steps also carry the
  `tenantId` (and `slackUserId` for per-user connect) so the binding is cryptographic, not
  positional.
- Verification is constant-time (`timingSafeEqual`), checks the HMAC first, then the `exp` (default
  TTL 10 min). A random `nonce` keeps tokens unique. A bad signature, wrong purpose, or expiry all
  fail closed with `400`.

### Uninstall and erasure purge (S2-7, D-4)

- `purgeTenant(tenantId)` deletes the tenant row; children cascade (`ON DELETE CASCADE`), and
  `audit_log` (no FK) is deleted explicitly first. The same code path serves Slack
  `app_uninstalled`/`tokens_revoked`, GitHub `installation.deleted`, and GDPR/CCPA erasure.
- Data **export** returns records as metadata only and never includes token ciphertext (the store
  returns `has_bot_token`/`has_user_token` booleans). See ADR 0006 for the vault.

## Consequences

- Isolation is enforced by Postgres, not by discipline. The pooling-leak risk (S2-3) is covered by
  an integration test that pins `max: 1` so two tenant transactions share one physical connection
  and still cannot see each other's rows (`packages/store/test/pg.int.test.ts`).
- `SET LOCAL ROLE` adds two statements per tenant transaction. Acceptable; both are cheap and local.
- The connecting DB role must be a superuser or a member of `ghsp_app` for `SET ROLE` to succeed.
  Documented for deploy; locally the `ghsp` superuser satisfies it.
- Residency (D-4) is a seam, not yet implemented: tenant home-region lives with the tenant row and
  routing/storage selection is deferred to a later phase. HIPAA is explicitly out of scope (no PHI;
  requires BAAs and a legal program code cannot deliver).
- The install flow needs real Slack/GitHub app credentials to run live; handlers depend on injected
  OAuth client interfaces so they build and unit-test with fakes (no network).
