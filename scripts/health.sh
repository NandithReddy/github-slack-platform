#!/usr/bin/env bash
# Assert that each local dependency answers. Retries briefly so it can be run right
# after startup. Exit non-zero if any service is still unhealthy after the window.
set -uo pipefail

RETRIES="${HEALTH_RETRIES:-20}"
SLEEP="${HEALTH_SLEEP:-2}"

probe() {
  local name="$1"
  shift
  for _ in $(seq 1 "$RETRIES"); do
    if "$@" >/dev/null 2>&1; then
      echo "  OK    $name"
      return 0
    fi
    sleep "$SLEEP"
  done
  echo "  FAIL  $name"
  return 1
}

fail=0
echo "Health check:"
probe "postgres" docker compose exec -T postgres pg_isready -U ghsp -d ghsp || fail=1
probe "redis" docker compose exec -T redis redis-cli ping || fail=1
probe "localstack" curl -sf http://localhost:4566/_localstack/health || fail=1

if [ "$fail" -ne 0 ]; then
  echo "One or more services are unhealthy." >&2
  exit 1
fi
echo "All services healthy."
