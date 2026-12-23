# Runbook: secret & key rotation

Secrets are per-app and per-environment (ADR 0005). Nothing secret is logged (redaction lives in
`@ghsp/observability`); `.env` is gitignored.

## Slack signing secret / client secret

1. Rotate in the Slack app config (per environment).
2. Update `SLACK_SIGNING_SECRET` / `SLACK_CLIENT_SECRET` in the environment and restart the gateway
   and admin-api.
3. Verify: a signed test webhook is accepted (`/github/webhook` for GitHub; a Slack event for
   Slack) and a forged one is rejected. The 5-minute timestamp window bounds replay during the swap.

## GitHub webhook secret / App private key

1. Rotate in the GitHub App settings. For the private key, generate a new one and keep the old key
   valid until all instances pick up the new one.
2. Update `GITHUB_WEBHOOK_SECRET` / `GITHUB_APP_PRIVATE_KEY` and restart the gateway, admin-api and
   workers (installation-token minting uses the App key).
3. Verify: a signed delivery is accepted; installation tokens mint successfully (a notification
   posts). Use GitHub's "Redeliver" on a recent webhook to confirm.

## KMS token key (`KMS_TOKEN_KEY_ID`)

Bot/user tokens are envelope-encrypted (ADR 0006). To rotate the KMS key:

1. Enable the new key/alias; keep the old key enabled for decrypt.
2. Point `KMS_TOKEN_KEY_ID` at the new alias; new installs encrypt under it.
3. Re-encrypt existing ciphertext (decrypt with old, encrypt with new) during a maintenance window,
   or let it roll forward on next token refresh. Disable the old key only once nothing references it.

## OAuth user tokens

Slack token rotation (refresh tokens, O-5) is not enabled by default; if enabled, the refresh path
re-encrypts under the current KMS key. Revoking a user link erases the stored token
(see [tenant-data.md](tenant-data.md)).
