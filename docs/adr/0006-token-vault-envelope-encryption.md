# ADR 0006 — Token vault (KMS envelope encryption)

- Status: Accepted
- Date: 2026-12-22
- Deciders: Nandith Reddy (owner)
- Phase: 2 (multi-tenant install and token vault)
- Resolves: ARCHITECTURE §6 (secrets); DECISIONS-NEEDED **D-5** (store metadata only),
  **D-6** (long-lived bot tokens)

## Context

Install stores third-party credentials: Slack bot tokens (`xoxb-…`, long-lived per D-6) and GitHub
per-user OAuth tokens. These are the keys to tenants' workspaces and repos. They must be encrypted
at rest with per-record data keys and must never appear in logs, exports, or error messages. We
store **metadata only** (D-5) — no message bodies, no file contents — so tokens are the only
high-value secret at rest in Postgres.

## Decision

- **Envelope encryption** (`packages/store/src/vault.ts`). For each `encrypt(plaintext)`:
  1. `KMS GenerateDataKey(KeySpec = AES_256)` mints a fresh 256-bit data key, returned both in
     plaintext and KMS-wrapped.
  2. AES-256-**GCM** encrypts the token under the plaintext data key with a random 12-byte IV.
  3. The stored blob is `base64(wrappedKey).base64(iv).base64(tag).base64(ciphertext)` — the
     plaintext data key is **zeroed** (`key.fill(0)`) in a `finally` and never persisted.
- **Decrypt** reverses it: `KMS Decrypt(wrappedKey)` → plaintext data key → AES-GCM verify+decrypt,
  then zero the key.
- The KMS key is referenced by alias (`KMS_TOKEN_KEY_ID`, default `alias/ghsp-tenant`); LocalStack
  provides it locally (ADR 0001), real KMS in cloud. The same code targets both via
  `AWS_ENDPOINT_URL`.
- **No plaintext token leaves the vault boundary.** Data export returns `has_*_token` booleans, not
  ciphertext (ADR 0005); the observability redactor already masks `xoxb-`/`gho-`/JWT shapes in logs
  (Phase 0).

## Consequences

- A fresh data key + IV per operation means identical plaintexts yield distinct ciphertext (proven
  in `packages/store/test/vault.int.test.ts`), and compromise of one record's data key does not
  affect others. GCM gives authenticated encryption, so tampered ciphertext fails to decrypt.
- Two KMS calls per token operation (one per encrypt, one per decrypt). For install that is rare;
  if a hot path later decrypts tokens per event, add a short-lived in-memory plaintext-key cache
  keyed on the wrapped key — not done now (install volume does not warrant it).
- Long-lived Slack bot tokens (D-6) mean no refresh machinery, at the cost of a longer-lived
  secret; mitigated by encryption at rest, redaction, and full purge on uninstall/erasure.
- Rotation: KMS key rotation re-wraps nothing automatically; stored blobs stay decryptable under the
  old key version. A re-encrypt job is a later-phase concern, not required now.
