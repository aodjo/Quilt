#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../worker"
state=$(mktemp -d)
cleanup() {
  if [[ -n "${pid:-}" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$state"
}
trap cleanup EXIT
export WRANGLER_SEND_METRICS=false
wrangler=./node_modules/.bin/wrangler
"$wrangler" d1 migrations apply quilt --local --persist-to "$state" > "$state/migrations.log" || {
  tail -40 "$state/migrations.log"
  exit 1
}
port=$(node -e 'const s=require("node:net").createServer(); s.listen(0, "127.0.0.1", () => {console.log(s.address().port); s.close()})')
"$wrangler" dev --local --ip 127.0.0.1 --port "$port" --inspector-port 0 --persist-to "$state" \
  --var "SESSION_SECRET:$(openssl rand -hex 32)" --var ADMIN_EMAIL:admin@example.test \
  --var GOOGLE_CLIENT_ID:quilt-test-client --var GOOGLE_CLIENT_SECRET:test-only \
  --var PUBLIC_ORIGIN:https://quilt.example.test > "$state/worker.log" 2>&1 &
pid=$!
node ../scripts/check-runtime.mjs "http://127.0.0.1:$port" worker || {
  tail -25 "$state/worker.log"
  exit 1
}
