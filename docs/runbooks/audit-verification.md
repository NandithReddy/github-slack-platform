# Runbook: audit-log verification

The audit log is tamper-evident: every row is chained per tenant with a SHA-256
`prev_hash` → `row_hash` (ADR 0012, REVIEW S3-4). Any insert, edit, delete or reorder breaks the
chain.

## Verify a tenant's chain

Via the admin-api (bearer-guarded):

```
curl -s -H "authorization: Bearer $ADMIN_API_TOKEN" \
  "$ADMIN_URL/admin/audit/verify?tenant_id=$TENANT_ID"
```

- `200 {"ok":true,"count":N}` — intact.
- `409 {"ok":false,"brokenAtId":"<id>","count":N}` — the chain breaks at row `<id>`.

Or open `GET /admin/dashboard`, paste the tenant id + token, and read the "Audit chain" line.

## Export the trail

```
curl -s -H "authorization: Bearer $ADMIN_API_TOKEN" \
  "$ADMIN_URL/admin/audit?tenant_id=$TENANT_ID"            # JSON: { verification, rows }
curl -s -H "authorization: Bearer $ADMIN_API_TOKEN" \
  "$ADMIN_URL/admin/audit?tenant_id=$TENANT_ID&format=csv" # CSV (x-audit-chain-ok header)
```

## If the chain is broken

1. **Treat it as a security incident.** A break means a row was altered or removed out-of-band —
   application code only ever appends (chained).
2. Note `brokenAtId`: the first row that fails. Rows **before** it are still trustworthy (their
   hashes verify against their predecessors); the break is at or after that id.
3. Preserve evidence: snapshot `audit_log` for the tenant before any remediation.
4. Investigate direct database access — the app never updates or deletes `audit_log` rows.
