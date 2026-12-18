// Exercise the HTTP boundary in a disposable deployment. Never follow OAuth redirects.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const [origin, target] = process.argv.slice(2);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.ok(['docker', 'worker'].includes(target));
const docker = target === 'docker';
const get = (path) => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
for (let i = 0; i < 60; i++) {
  try {
    const response = await get('/version.json');
    assert.equal(response.status, 200);
    assert.ok((await response.json()).version);
    break;
  } catch (error) {
    if (i === 59) throw error;
    await delay(500);
  }
}
if (docker) assert.equal((await get('/healthz')).status, 200);
const capabilities = await get('/api/auth/host-capabilities');
assert.equal(capabilities.status, 200);
assert.match(capabilities.headers.get('content-security-policy') ?? '', /default-src 'self'/);
assert.deepEqual(await capabilities.json(), {
  selfHosted: docker, collaboration: docker, publishing: true,
});
assert.equal((await get('/api/hosting/pages/test-doc/publication')).status, 401);
if (!docker) {
  const published = await get('/api/public/runtime-check');
  assert.equal(published.status, 200);
  assert.equal(published.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await published.json(), { type: 'doc', title: 'Published', content: '[]', updatedAt: 1 });
}
const status = await get('/api/auth/sso-status');
assert.deepEqual(await status.json(), { google: true, clientId: 'quilt-test-client' });
const start = await get('/api/auth/google');
assert.equal(start.status, 302);
const redirect = new URL(start.headers.get('location'));
assert.equal(redirect.origin, 'https://accounts.google.com');
assert.equal(redirect.searchParams.get('redirect_uri'), 'https://quilt.example.test/api/auth/google/callback');
console.log(target, 'passed startup, SPA manifest, capabilities, CSP and Google login redirect');
