#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
image="quilt-smoke:$(openssl rand -hex 8)"
cleanup() {
  if [[ -n "${container:-}" ]]; then docker rm -f -v "$container" >/dev/null || true; fi
  docker image rm "$image" >/dev/null || true
}
trap cleanup EXIT
docker build -t "$image" .
container=$(docker run -d -p 127.0.0.1::8788 -v /data \
  -e SESSION_SECRET="$(openssl rand -hex 32)" -e ADMIN_EMAIL=admin@example.test \
  -e GOOGLE_CLIENT_ID=quilt-test-client -e GOOGLE_CLIENT_SECRET=test-only \
  -e PUBLIC_ORIGIN=https://quilt.example.test "$image")
address=$(docker port "$container" 8788/tcp)
node scripts/check-runtime.mjs "http://$address" docker || {
  docker logs "$container"
  exit 1
}
