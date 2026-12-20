// Run the updater in workerd against local D1 and the actual CI package.
// The only simulated services are the public release and Cloudflare APIs.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';

const bytes = readFileSync('quilt-worker.bin');
const head = bytes.indexOf(10);
const index = JSON.parse(bytes.subarray(0, head));
const moduleBytes = bytes.subarray(head + 1, head + 1 + index.moduleSize);
const sha = data => createHash('sha256').update(data).digest('hex');
const digest = 'sha256:' + sha(bytes);
const account = 'a'.repeat(32);
const version = index.version;
const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import { directUpdates, runDirectUpdate } from './src/lib/cloudflare-release';
    export default { async fetch(req, env) {
      const updates = directUpdates(env.DB);
      if (req.method === 'PUT') {
        await runDirectUpdate(env.DB, env.QUILT_CLOUDFLARE);
        return Response.json({});
      }
      return Response.json(req.method === 'POST' ? await updates.start(await req.text()) : await updates.check());
    }};
  ` },
  format: 'esm', write: false, bundle: true,
  plugins: [{ name: 'older-install', setup(b) {
    b.onLoad({ filter: /client[/\\]package\.json$/ }, () => ({ contents: '{"version":"0.0.1"}', loader: 'json' }));
  } }],
});
let uploads = 0, installs = 0, corrupt = true, refuse = false, changed = false;
const root = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers';
const github = 'https://api.github.com/repos/aodjo/Quilt/releases/';
const ok = result => Response.json({ success: true, result });
const env = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: outputFiles[0].text, compatibilityDate: index.date,
  bindings: { QUILT_CLOUDFLARE: JSON.stringify({ account, name: 'example', token: 'test-only' }) },
  d1Databases: ['DB'],
  async outboundService(req) {
    const auth = req.headers.get('authorization');
    if (req.url.startsWith(github)) {
      assert.equal(auth, null);
      if (req.url === github + 'latest') return Response.json({
        tag_name: 'v' + version, assets: [{ id: 7, name: 'quilt-worker.bin', size: bytes.length,
          digest: changed ? 'sha256:' + '0'.repeat(64) : digest }],
      });
      assert.equal(req.url, github + 'assets/7');
      const sent = Buffer.from(bytes);
      if (corrupt) sent[0] ^= 1;
      return new Response(sent);
    }
    if (req.url === root + '/assets/upload?base64=true') {
      assert.equal(auth, 'Bearer upload-session');
      const form = await req.formData();
      const assets = new Map(Object.values(index.assets).map(file => [file.hash, file]));
      for (const [hash, file] of form) {
        const original = assets.get(hash);
        assert.equal(file.type, original.type);
        const data = Buffer.from(await file.text(), 'base64');
        assert.equal(data.length, original.size);
        assert.equal(createHash('sha256').update(file.type).update(data).digest('hex').slice(0, 32), hash);
      }
      uploads++;
      return ok({ jwt: 'ready' });
    }
    assert.equal(auth, 'Bearer test-only');
    if (req.url === root + '/scripts/example/assets-upload-session') {
      const { manifest } = await req.json();
      assert.equal(manifest['/index.html'].size, readFileSync('../client/dist/index.html').length);
      const hashes = [...new Set(Object.values(manifest).map(file => file.hash))];
      return uploads ? ok({ buckets: [], jwt: 'ready' }) : ok({ buckets: [hashes], jwt: 'upload-session' });
    }
    assert.equal(req.url, root + '/scripts/example?excludeScript=true&bindings_inherit=strict');
    assert.equal(req.method, 'PUT');
    const form = await req.formData();
    const meta = JSON.parse(form.get('metadata'));
    assert.equal(meta.assets.jwt, 'ready');
    assert.ok(!JSON.stringify(meta).includes('test-only'));
    for (const type of ['d1','durable_object_namespace','secret_text','r2_bucket'])
      assert.ok(meta.keep_bindings.includes(type));
    assert.equal(sha(Buffer.from(await form.get('entry.js').arrayBuffer())), sha(moduleBytes));
    if (refuse) return new Response(null, { status: 403 });
    installs++;
    return ok({});
  },
}));
try {
  const db = await env.getD1Database('DB');
  await db.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT UNIQUE);');
  for (const { name, statements } of index.migrations.slice(0, -1)) {
    await db.batch([
      ...statements.map(sql => db.prepare(sql)),
      db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(name),
    ]);
  }
  const call = async (method = 'GET', body) => {
    const response = await env.dispatchFetch('http://local/', { method, body });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(!JSON.stringify(result).includes('test-only'));
    return result.phase;
  };
  const start = () => call('POST', version);
  const run = () => call('PUT');
  assert.equal(await call('POST', '999.0.0'), 'available');
  await run();
  assert.equal(uploads, 0);
  assert.equal(await start(), 'deploying');
  await run();
  assert.equal(await call(), 'failed');
  assert.equal(uploads, 0);
  corrupt = false;
  await start();
  changed = true;
  await run();
  changed = false;
  assert.equal(await call(), 'failed');
  assert.equal(uploads, 0);
  refuse = true;
  await start();
  await run();
  assert.equal(await call(), 'failed');
  assert.equal(uploads, 1);
  assert.equal(installs, 0);
  // Retrying after a failed PUT must not replay an applied migration.
  assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM d1_migrations').first()).total, index.migrations.length);
  refuse = false;
  await Promise.all([start(), start()]);
  await Promise.all([run(), run()]);
  assert.equal(installs, 1);
  assert.equal(await call(), 'deploying');
  console.log('Worker bundle verified in workerd: digest, stale release, upload, retry and concurrent jobs');
} finally {
  await env.dispose();
}
