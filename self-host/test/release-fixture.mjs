// Test-only release transport inherited by the supervisor and its child.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const real = globalThis.fetch;
globalThis.fetch = async (resource, init) => {
  const base = 'https://api.github.com/repos/test/quilt/releases/';
  if (!String(resource).startsWith(base)) return real(resource, init);
  const mode = readFileSync(process.env.FIXTURE_FILE, 'utf8');
  let data = readFileSync('dist/quilt-node24.json.gz');
  const bundle = JSON.parse(gunzipSync(data).toString());
  if (mode === 'broken') {
    // Fail at startup after a write to ensure that the backup is actually restored.
    bundle.files['server.cjs'] = Buffer.from(
      "require('node:fs').writeFileSync(process.env.DATA_DIR + '/quilt.sqlite', 'invalid');process.exit(1)",
    ).toString('base64');
    data = gzipSync(JSON.stringify(bundle));
  }
  if (resource === base + 'assets/123') return new Response(data);
  if (mode === 'missing') return new Response(null, { status: 404 });
  return Response.json({
    tag_name: 'v' + bundle.version,
    assets: [{ name: 'quilt-node24.json.gz', id: 123, size: data.length,
      digest: 'sha256:' + (mode === 'bad-digest' ? '0'.repeat(64) : createHash('sha256').update(data).digest('hex')) }],
  });
};
