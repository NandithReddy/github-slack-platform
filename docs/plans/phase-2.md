# Phase 2 plan — Install and linking

Status: **DONE (2026-12-22).** Built tests-first; acceptance 1–7 proven — see
[docs/validation/phase-2.md](../validation/phase-2.md). Decisions recorded in ADR 0005 (tenancy/RLS
+ install state) and ADR 0006 (token vault). Depends on phase 1 and the resolved gate:
D-3 = distributed, D-4 = GDPR/CCPA + residency seam (no HIPAA), D-5 = metadata-only,
D-6 = long-lived bot tokens, plus REVIEW S2-3 (RLS + pooling) and S2-7 (uninstall purge).

## Acceptance test (from ARCHITECTURE §11, phase 2)

> **Done when:** a second test workspace installs and cannot read the first one's data.

Concretely, phase 2 is done when automated tests prove:

1. **Slack OAuth install** exchanges an authorization code and persists a `tenant` +
   `slack_installation` with the bot token **stored only encrypted** (no plaintext at rest).
2. **GitHub App install** links an `installation` to the correct tenant via a **signed, expiring
   `state`** carried through the install (no cross-tenant linking).
3. **User linking**: a Slack user completes GitHub OAuth and a `user_link` row stores an encrypted
   user token.
4. **Row-level security (S2-3)**: with a tenant context set, queries return only that tenant's
   rows; after a pooled connection is reused by another tenant, it **cannot** read the first
   tenant's rows (the pooling-leak test).
5. **Uninstall (S2-7)**: handling `app_uninstalled` / `installation.deleted` purges that tenant's
   data.
6. **GDPR/CCPA (D-4)**: a tenant/user data **export** returns the stored records and **erasure**
   removes them.
7. **Token vault**: `encrypt → decrypt` round-trips through KMS; ciphertext ≠ plaintext.

## Scope (only this)

- `packages/store` Postgres layer: connection pool, a forward-only **migration runner**, SQL
  migrations for `tenant`, `slack_installation`, `github_installation`, `user_link` (+ `audit_log`
  minimal), and **RLS** policies.
- Tenant-scoped repositories using `SET LOCAL app.tenant_id` inside a transaction (S2-3).
- **Token vault** (`packages/store/vault.ts`): envelope encryption via KMS (LocalStack
  `GenerateDataKey`/`Decrypt`).
- New `apps/admin-api`: browser-facing OAuth/install endpoints and admin (export/erasure)
  endpoints. All Slack/GitHub token exchanges go through an **injected HTTP client** so tests use
  fakes — no real Slack/GitHub needed to build or test. The owner wires real dev apps later.
- Signed, expiring **install `state`** (HMAC + TTL + nonce) binding the Slack install to the
  GitHub install.
- Uninstall purge handler; GDPR/CCPA export + erasure; a documented **residency config seam**
  (`AWS_REGION` / future `DATA_RESIDENCY_REGION`).
- Docs: ADR 0005 (tenancy + RLS + state signing), ADR 0006 (token vault), THREAT-MODEL update,
  `docs/validation/phase-2.md`.

**Explicitly NOT in phase 2:** notifications / `worker-notify` (phase 3), Slack actions (phase 4),
an admin **UI** (API only), real Slack/GitHub app registration (owner does this when going live),
Slack token rotation (D-6 = long-lived for now), cross-store SQS→handler wiring for uninstall
(the purge function + repo are proven here; event routing lands with workers).

## Design decisions baked in

- **Distributed OAuth (D-3):** per-workspace bot tokens; `tenant` is one Slack workspace; multiple
  `github_installation`s may link to one tenant.
- **RLS via `SET LOCAL` (S2-3):** tenant context is set per-transaction, never session-level, so a
  pooled connection cannot leak the previous tenant. A test proves cross-tenant denial after reuse.
- **Envelope encryption (D-6, §6):** tokens are encrypted with a KMS data key; only ciphertext +
  wrapped key are stored. Tokens are treated as **opaque** strings (RESEARCH §6).
- **Signed state:** `base64url(payload).hmac`, payload carries `{ slackTeam, nonce, exp }`;
  verified and expiry-checked on callback. Prevents cross-tenant install binding and replay.
- **Metadata-only (D-5):** store IDs/refs, never message bodies.
- **No secret logging:** reuse `@ghsp/observability` redaction; tokens never logged.

## Tasks, in order (each tests-first)

1. **Postgres foundation** (`packages/store`): `pg` pool; migration runner; migrations
   `0001_core_tables.sql` (tables) and `0002_rls.sql` (enable RLS + policies). Integration test:
   migrations apply cleanly and are idempotent.
2. **Tenant-scoped repos + RLS/pooling test (S2-3):** `withTenant(pool, tenantId, fn)` (tx +
   `SET LOCAL`); repos for each table. Integration test proves tenant A's reused connection cannot
   read tenant B's rows.
3. **Token vault:** `createVault({ kms, keyId }).encrypt/decrypt`. Integration test vs LocalStack
   KMS (round-trip, ciphertext ≠ plaintext).
4. **Install state + Slack install:** `signState`/`verifyState` (unit); `handleSlackInstall`
   (redirect) and `handleSlackOAuthCallback` (exchange via injected client → upsert tenant +
   encrypted bot token). Unit tests with a fake OAuth client.
5. **GitHub linking + user connect:** `handleGitHubSetup` (installation_id + state → link
   `github_installation`); `handleGitHubConnect` / `handleGitHubUserCallback` (user OAuth →
   encrypted `user_link`). Unit tests.
6. **Uninstall purge (S2-7):** `purgeTenant(tenantId)` repo + `handleUninstall` for
   `app_uninstalled` / `tokens_revoked` / `installation.deleted`. Integration test.
7. **GDPR/CCPA (D-4):** `exportTenant(tenantId)` and `eraseTenant(tenantId)` (+ per-user erase);
   admin-api endpoints. Tests.
8. **Residency seam + docs:** document the region config var; ADR 0005, ADR 0006; THREAT-MODEL
   update; `docs/validation/phase-2.md`.

## Interfaces (sketch)

- `runMigrations(pool, dir): Promise<void>`
- `withTenant<T>(pool, tenantId, fn: (tx) => Promise<T>): Promise<T>`
- repos: `tenants`, `slackInstallations`, `githubInstallations`, `userLinks` (tenant-scoped)
- `createVault({ kms, keyId }): { encrypt(plaintext: string): Promise<string>; decrypt(blob: string): Promise<string> }`
- `signState(secret, payload): string` / `verifyState(secret, token, now?): Payload | null`
- `handleSlackOAuthCallback(req, deps): Promise<HttpResponse>` (and the other handlers)
- `exportTenant(tenantId)`, `eraseTenant(tenantId)`, `purgeTenant(tenantId)`

## Test strategy

- **Unit (CI, no cloud):** state sign/verify (valid/tampered/expired), token-exchange handlers with
  a fake HTTP client, state binding, erasure/export logic over fakes.
- **Integration (local + gated on `DATABASE_URL`/`AWS_ENDPOINT_URL`):** migrations against the real
  Postgres container; **RLS + pooling** isolation; KMS vault round-trip. These prove the headline
  acceptance (criterion 4).
- Show acceptance criteria 1–7 as executable tests.

## Risks / watch-items

- **RLS + pooling leak (S2-3)** — the central risk; the isolation test must force connection reuse.
- **LocalStack KMS fidelity** — verify `GenerateDataKey`/`Decrypt` behave; note any gap.
- **State replay / forgery** — HMAC + TTL + nonce; test tampered and expired states.
- **Forward-only migrations** — expand/backfill/contract; never edit a shipped migration.
- **Secrets** — tokens only ever stored encrypted; never logged (redaction).

## ADRs this phase will add

- `0005-tenancy-rls-and-install-state.md`
- `0006-token-vault-envelope-encryption.md`

## STOP

Owner approved plan-first then build; proceeding to build tests-first against this plan.
