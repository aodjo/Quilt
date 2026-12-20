// A small JSON index followed by the module bytes and ready-to-upload base64
// assets. The Worker never has to inflate a tarball or execute release code.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { unstable_readConfig, unstable_splitSqlQuery } from 'wrangler';

const config = unstable_readConfig({ config: 'wrangler.jsonc' });
const client = '../client/dist';
const version = JSON.parse(readFileSync('../client/package.json')).version;
assert.equal(JSON.parse(readFileSync(join(client, 'version.json'))).version, version);
assert.equal(config.migrations.at(-1).tag, 'v1', 'New Durable Objects require an updater format change');
const types = {
  '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.txt': 'text/plain', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
};
const temp = mkdtempSync(join(tmpdir(), 'quilt-worker-'));
try {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', temp],
    { stdio: 'inherit' });
  const modules = readdirSync(temp).filter(name => !name.endsWith('.map') && name !== 'README.md');
  assert.deepEqual(modules, ['entry.js']);
  const script = readFileSync(join(temp, 'entry.js'));
  const chunks = [script];
  let offset = script.length;
  const assets = {};
  for (const path of readdirSync(client, { recursive: true, withFileTypes: true })) {
    if (!path.isFile()) continue;
    const file = join(path.parentPath, path.name);
    const route = file.slice(client.length);
    assert.match(route, /^\/[\w./-]+$/);
    const type = types[extname(file)];
    assert.ok(type, 'Add MIME type for ' + route);
    const bytes = readFileSync(file);
    const hash = createHash('sha256').update(type).update(bytes).digest('hex').slice(0, 32);
    const data = Buffer.from(bytes.toString('base64'));
    assets[route] = { hash, type, size: bytes.length, offset, length: data.length };
    offset += data.length;
    chunks.push(data);
  }
  const migrations = readdirSync('migrations').filter(f => f.endsWith('.sql')).sort().map(name => ({
    name, statements: unstable_splitSqlQuery(readFileSync(join('migrations', name), 'utf8')),
  }));
  const header = Buffer.from(JSON.stringify({
    format: 1, version, moduleSize: script.length, assets, migrations,
    date: config.compatibility_date, flags: config.compatibility_flags,
  }) + '\n');
  assert.ok(header.length < 1024 * 1024 && offset + header.length <= 24 * 1024 * 1024);
  writeFileSync('quilt-worker.bin', Buffer.concat([header, ...chunks]));
  console.log('Packaged Worker', version, Object.keys(assets).length, 'assets');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
