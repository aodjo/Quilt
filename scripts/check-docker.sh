#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Always use an isolated project and ignore the developer's local deployment.
unset SESSION_SECRET PUBLIC_ORIGIN ADMIN_EMAIL GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET SSO_ALLOWED_DOMAINS
unset COMPOSE_PROFILES FORM_EMAIL_FROM RESEND_API_KEY
export QUILT_PORT=$(node -e 'const s=require("node:net").createServer(); s.listen(0, "127.0.0.1", () => {console.log(s.address().port); s.close()})')
project="quilt-smoke-$(openssl rand -hex 8)"
compose=(docker compose -p "$project" -f compose.yaml --env-file /dev/null)
cleanup() {
  if [[ -n "${container:-}" ]]; then docker stop "$container" >/dev/null || true; fi
  "${compose[@]}" down --volumes --rmi local >/dev/null || true
}
trap cleanup EXIT

# A clean checkout must build and run without a host-side configuration step.
"${compose[@]}" up -d --wait --wait-timeout 60 quilt
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
const origin = 'http://localhost:' + process.env.QUILT_PORT;
const auth = 'http://127.0.0.1:' + process.env.QUILT_PORT + '/api/auth/';
const first = await (await fetch(auth + 'sso-status')).json();
assert.equal(first.setup, true);
assert.equal(first.adminEmailConfigured, false);
assert.equal(first.callbackUrl, origin + '/api/auth/google/callback');
const response = await fetch(auth + 'setup', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
  body: JSON.stringify({ mode: 'google', email: 'admin@example.test',
    google: { clientId: 'quilt-test.apps.googleusercontent.com', clientSecret: crypto.randomUUID() } }),
});
assert.equal(response.status, 200);
JS

# Reading the saved OAuth client after replacement requires the original session key.
"${compose[@]}" up -d --force-recreate --no-build --wait --wait-timeout 60 quilt
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
const auth = 'http://127.0.0.1:' + process.env.QUILT_PORT + '/api/auth/';
assert.deepEqual(await (await fetch(auth + 'sso-status')).json(),
  { google: true, clientId: 'quilt-test.apps.googleusercontent.com' });
assert.equal((await fetch(auth + 'google', { redirect: 'manual' })).status, 302);
console.log('Compose passed automatic setup and encrypted OAuth settings survived container replacement');
JS

# Deployments that already supply their own key and Google settings still work.
image=$("${compose[@]}" images -q quilt)
container=$(docker run --rm -d -p 127.0.0.1::8788 -v /data \
  -e SESSION_SECRET="$(openssl rand -hex 32)" -e ADMIN_EMAIL=admin@example.test \
  -e GOOGLE_CLIENT_ID=quilt-test-client -e GOOGLE_CLIENT_SECRET=test-only \
  -e PUBLIC_ORIGIN=https://quilt.example.test "$image")
address=$(docker port "$container" 8788/tcp)
node scripts/check-runtime.mjs "http://$address" docker || {
  docker logs "$container"
  exit 1
}
