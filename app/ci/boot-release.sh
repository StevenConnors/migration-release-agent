#!/bin/sh
set -eu
ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

docker compose exec -T db psql -U release -d billing -v ON_ERROR_STOP=1 \
  -c "SELECT id, amount_dollars FROM invoices ORDER BY id;" >/tmp/billing-release-rows.txt

PORT=4181 node services/billing/server.mjs &
BILLING=$!
PORT=4182 node services/invoicing/server.mjs &
INVOICING=$!

cleanup() {
  kill "$BILLING" "$INVOICING" 2>/dev/null || true
}
trap cleanup EXIT

i=0
while [ "$i" -lt 40 ]; do
  if curl -sf http://127.0.0.1:4181/health >/tmp/billing-health.txt \
    && curl -sf http://127.0.0.1:4182/health >/tmp/invoicing-health.txt; then
    echo "release boot ok"
    echo "billing:"
    cat /tmp/billing-health.txt
    echo "invoicing:"
    cat /tmp/invoicing-health.txt
    exit 0
  fi
  i=$((i + 1))
  sleep 0.25
done

echo "release boot failed" >&2
exit 1
