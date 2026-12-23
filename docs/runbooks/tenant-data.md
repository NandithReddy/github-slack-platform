# Runbook: tenant data export & erasure (GDPR/CCPA)

Privileged, bearer-guarded admin-api endpoints (D-4, ADR 0005). Token ciphertext is never included
in exports — the store returns `has_*_token` booleans.

## Export a tenant's data

```
curl -s -H "authorization: Bearer $ADMIN_API_TOKEN" \
  "$ADMIN_URL/admin/export?tenant_id=$TENANT_ID"
```

Returns the tenant row, Slack/GitHub installations (metadata), and user links (metadata). `404` if
the tenant does not exist. Pair with `GET /admin/audit?tenant_id=…` for the action history.

## Erase a tenant (right to be forgotten)

```
curl -s -X POST -H "authorization: Bearer $ADMIN_API_TOKEN" \
  "$ADMIN_URL/admin/erase?tenant_id=$TENANT_ID"
```

Full tenant purge; children cascade (installations, user links, subscriptions, approvals, audit
log). Irreversible — confirm the tenant id first (export it, keep the export per your retention
policy, then erase).

## Uninstall teardown

App uninstall (`app_uninstalled` / `installation.deleted`) drives the internal teardown endpoints
(`POST /internal/uninstall/slack|github`), which revoke/forget tokens for that tenant. Erasure is
the heavier, operator-initiated action; uninstall is the automatic one.

## Verify

- Export after erase returns `404`.
- No rows remain for the tenant in Postgres (`SELECT count(*) FROM audit_log WHERE tenant_id = …`
  returns 0, etc.).
