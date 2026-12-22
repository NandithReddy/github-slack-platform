# Phase 2 validation — multi-tenant install and token vault

Date: 2026-12-22. Validated locally (Node 25 dev runtime; CI pins Node 22). Integration tests ran
against the `make dev` stack: Postgres 16.4 and LocalStack KMS. (Host note: a native Postgres was
bound to `127.0.0.1:5432`, shadowing the container on loopback, so the Postgres integration run
used a throwaway `5433:5432` publish of the same container; no code or committed config changed.)

## Acceptance criteria (from docs/plans/phase-2.md) → evidence

| # | Criterion | Evidence | Result |
| --- | --- | --- | --- |
| 1 | Slack OAuth install persists `tenant` + `slack_installation`, bot token **encrypted only** | `apps/admin-api/test/slack-install.test.ts` (tenant created, token passed through vault before store, hands off to GitHub install) | ✅ |
| 2 | GitHub App install links installation → correct tenant via **signed, expiring `state`** (no cross-tenant linking) | `apps/admin-api/test/github-link.test.ts` (links on valid `github_setup` state; rejects cross-purpose and tampered state → `400`, no link) | ✅ |
| 3 | User linking stores an **encrypted** user token in `user_link` | `github-link.test.ts` (`user_link` carries `enc(gho-secret)`; tampered state rejected) | ✅ |
| 4 | **RLS (S2-3)**: tenant context returns only its rows; **no leak after pooled reuse** | `packages/store/test/pg.int.test.ts` against **real Postgres**, `max: 1` pool forces shared connection; each tenant sees only its own team | ✅ |
| 5 | **Uninstall (S2-7)** purges the tenant's data | `apps/admin-api/test/admin.test.ts` (slack team → purge; github installation → purge; unknown → no-op) + `pg.int.test.ts` purge/cascade against real Postgres | ✅ |
| 6 | **GDPR/CCPA (D-4)** export returns records; erasure removes them | `admin.test.ts` (export is metadata-only, **no token plaintext in body**; erase purges; both bearer-guarded) + `pg.int.test.ts` export asserts ciphertext absent | ✅ |
| 7 | **Token vault**: `encrypt → decrypt` round-trips through KMS; ciphertext ≠ plaintext | `packages/store/test/vault.int.test.ts` against **real LocalStack KMS** (round-trip; distinct ciphertext for same plaintext; 4-part blob) | ✅ |

> **ARCHITECTURE §11 gate — "a second workspace installs and cannot read the first one's data":**
> covered by criterion 4 (RLS pooling-leak test) plus the signed-state binding in criteria 1–3.

## Test summary

- Unit (run in CI, no cloud): admin-api 26 (state 5, slack-install 5, github-link 7, admin/uninstall 9).
  Full repo unit suite stays green (`make ci`: 12 Turbo tasks, format-check clean).
- Integration (run locally against the `make dev` stack; auto-skip when `DATABASE_URL` /
  `AWS_ENDPOINT_URL` unset): store 9 total — Postgres migrations idempotency, RLS pooling isolation,
  purge/cascade, metadata export (no ciphertext); KMS vault round-trip + distinct ciphertext; plus
  the Phase 1 DynamoDB/S3/SQS tests. All pass.

## Design decisions realized

- **RLS via non-owner role** (`ghsp_app`, `SET LOCAL ROLE`) so owner RLS-bypass does not defeat the
  policies; `app.tenant_id` set `LOCAL` per transaction so it cannot leak across pooled reuse — ADR 0005.
- **Signed install state** (HMAC + purpose + nonce + 10-min expiry, constant-time verify) binds each
  install step to a tenant/purpose — ADR 0005.
- **Token vault** envelope encryption (KMS data key + AES-256-GCM, data key zeroed after use); exports
  and logs never carry plaintext — ADR 0006.
- Handlers depend on injected OAuth client interfaces (Slack/GitHub user + App) and an `AdminStore`
  interface, so the whole install flow builds and unit-tests with fakes — no live Slack/GitHub needed.

## Deviations / notes

- The GitHub org login is **not** present in the App Setup-URL redirect; the setup handler reads it
  from an authenticated App-JWT call (`GET /app/installations/{id}`), modeled as the injectable
  `GitHubAppClient`. Live runs need `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`.
- `audit_log` has no FK to `tenant`, so `purgeTenant` deletes it explicitly before the cascade.
- CI still does not run the LocalStack/Postgres integration tests (no service containers). Follow-up
  carried from Phase 1: add Postgres + LocalStack services to CI so criteria 4/6/7 are proven there,
  not only locally.

## Follow-ups into later phases

- Residency (D-4) is a seam only (tenant home-region field); routing/storage selection is deferred.
- Wire the gateway's `app_uninstalled` / `installation.deleted` ingestion (Phase 1 seam) to the
  admin-api uninstall endpoints (or the worker) so teardown is end-to-end, not endpoint-only.
- Per-event token decryption cache, if a hot path later decrypts per event (ADR 0006).
