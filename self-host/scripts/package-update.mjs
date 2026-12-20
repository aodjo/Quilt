// Build a self-contained Linux/Node 24 release. Ship no host configuration,
// local files or dependencies from the developer's runtime.
import { build } from 'esbuild';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const { version } = JSON.parse(readFileSync('../client/package.json', 'utf8'));
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.equal(JSON.parse(readFileSync('../client/dist/version.json', 'utf8')).version, version);
const result = await build({
  entryPoints: ['src/index.ts'], bundle: true, write: false,
  platform: 'node', target: 'node24', format: 'cjs',
});
const files = { 'server.cjs': Buffer.from(result.outputFiles[0].contents).toString('base64') };
for (const [dest, source] of [['client', '../client/dist'], ['migrations', '../worker/migrations']]) {
  for (const item of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const path = join(item.parentPath, item.name);
    const file = path.slice(source.length + 1);
    if (!/^[\w./-]+$/.test(file) || file.split('/').some(p => p.startsWith('.')) ||
        (dest === 'migrations' && !file.endsWith('.sql'))) throw new Error('Unexpected release file: ' + file);
    files[dest + '/' + file] = readFileSync(path).toString('base64');
  }
}
const bundle = gzipSync(JSON.stringify({ version, format: 1, files }));
assert.ok(bundle.length <= 32 * 1024 * 1024);
writeFileSync('dist/quilt-node24.json.gz', bundle);
console.log('Packaged Quilt', version, Object.keys(files).length, 'files');
