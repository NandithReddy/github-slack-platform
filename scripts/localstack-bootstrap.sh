#!/usr/bin/env bash
# Provision the LocalStack resources the platform uses, mirroring docs/ARCHITECTURE.md §5.
# Idempotent: safe to run repeatedly.
set -euo pipefail

COMPOSE="docker compose"
AWSLOCAL=($COMPOSE exec -T localstack awslocal)
REGION="${AWS_DEFAULT_REGION:-us-east-1}"

echo "Waiting for LocalStack to be ready..."
for i in $(seq 1 30); do
  if "${AWSLOCAL[@]}" sqs list-queues >/dev/null 2>&1; then
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "LocalStack did not become ready in time" >&2
    exit 1
  fi
  sleep 2
done

echo "SQS queues:"
for base in interactive notification bulk; do
  "${AWSLOCAL[@]}" sqs create-queue --queue-name "ghsp-${base}" >/dev/null
  "${AWSLOCAL[@]}" sqs create-queue --queue-name "ghsp-${base}-dlq" >/dev/null
  echo "  ghsp-${base} (+ dlq)"
done

echo "S3 bucket:"
"${AWSLOCAL[@]}" s3api create-bucket --bucket ghsp-raw-payloads >/dev/null 2>&1 || true
echo "  ghsp-raw-payloads"

create_table() {
  local name="$1"
  shift
  if "${AWSLOCAL[@]}" dynamodb describe-table --table-name "$name" >/dev/null 2>&1; then
    echo "  $name (exists)"
    return
  fi
  "${AWSLOCAL[@]}" dynamodb create-table --table-name "$name" "$@" \
    --billing-mode PAY_PER_REQUEST >/dev/null
  echo "  $name"
}

echo "DynamoDB tables:"
create_table ghsp-idempotency \
  --attribute-definitions AttributeName=delivery_id,AttributeType=S \
  --key-schema AttributeName=delivery_id,KeyType=HASH
create_table ghsp-thread-map \
  --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=channel_id,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH AttributeName=channel_id,KeyType=RANGE
create_table ghsp-delivery-state \
  --attribute-definitions AttributeName=request_id,AttributeType=S \
  --key-schema AttributeName=request_id,KeyType=HASH

# TTL (best-effort; mirrors the 7-day / 30-day retention in ARCHITECTURE §5)
"${AWSLOCAL[@]}" dynamodb update-time-to-live --table-name ghsp-idempotency \
  --time-to-live-specification "Enabled=true,AttributeName=expires_at" >/dev/null 2>&1 || true
"${AWSLOCAL[@]}" dynamodb update-time-to-live --table-name ghsp-delivery-state \
  --time-to-live-specification "Enabled=true,AttributeName=expires_at" >/dev/null 2>&1 || true

echo "KMS key + alias:"
KEY_ID="$("${AWSLOCAL[@]}" kms create-key --query 'KeyMetadata.KeyId' --output text 2>/dev/null || true)"
if [ -n "${KEY_ID:-}" ]; then
  "${AWSLOCAL[@]}" kms create-alias --alias-name alias/ghsp-tenant --target-key-id "$KEY_ID" \
    >/dev/null 2>&1 || true
  echo "  $KEY_ID (alias/ghsp-tenant)"
fi

echo "LocalStack bootstrap complete (region: ${REGION})."
