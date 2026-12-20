// Use the operator's existing Wrangler login for the initial deployment. Only
// the separate, account-scoped Workers Scripts token is stored with Quilt.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { unstable_readConfig } from 'wrangler';

function wrangler(args, capture = false) {
  return execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8',
  });
}

async function readToken() {
  if (!process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    let value = '';
    for await (const chunk of process.stdin) value += chunk;
    return value.trim();
  }
  console.log('선택한 계정에 Workers Scripts 편집 권한이 있는 Cloudflare API 토큰을 입력하세요.');
  process.stdout.write('Cloudflare API token (입력 숨김) > ');
  const rl = createInterface({
    input: process.stdin, terminal: true,
    output: new Writable({ write(_data, _encoding, done) { done(); } }),
  });
  rl.on('SIGINT', () => rl.close());
  try { return (await rl.question('')).trim(); }
  finally { rl.close(); console.log(); }
}

const config = unstable_readConfig({ config: 'wrangler.jsonc' });
const name = config.name;
if (!/^[a-z0-9-]+$/.test(name ?? '') || !config.triggers?.crons?.includes('* * * * *'))
  throw new Error('Check the Worker name and one-minute cron in wrangler.jsonc');
const db = config.d1_databases.find(binding => binding.binding === 'DB');
if (!db?.database_id || db.database_id === '00000000-0000-0000-0000-000000000000')
  throw new Error('Set your D1 database_id in wrangler.jsonc first');
const clientVersion = JSON.parse(readFileSync('../client/package.json', 'utf8')).version;
const builtVersion = JSON.parse(readFileSync('../client/dist/version.json', 'utf8')).version;
if (builtVersion !== clientVersion) throw new Error('Rebuild the client before deploying');
let account = config.account_id ?? process.env.CLOUDFLARE_ACCOUNT_ID;
if (!account) {
  const { accounts } = JSON.parse(wrangler(['whoami', '--json'], true));
  if (accounts?.length === 1) account = accounts[0].id;
}
if (!/^[a-f0-9]{32}$/.test(account ?? '')) throw new Error('Select account_id in wrangler.jsonc first');
process.env.CLOUDFLARE_ACCOUNT_ID = account;
console.log('Quilt Worker', name, '· D1', db.database_name, '· account …' + account.slice(-6));
const token = await readToken();
if (!token || /\s/.test(token)) throw new Error('Cloudflare token required');
const check = await fetch('https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/scripts', {
  headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000),
});
if (!check.ok || !(await check.json()).success) throw new Error('Check the token and selected Cloudflare account');
const folder = mkdtempSync(join(tmpdir(), 'quilt-install-'));
try {
  const file = join(folder, 'secrets.json');
  writeFileSync(file, JSON.stringify({ QUILT_CLOUDFLARE: JSON.stringify({ account, name, token }) }), { mode: 0o600 });
  wrangler(['d1', 'migrations', 'apply', 'DB', '--remote']);
  wrangler(['deploy', '--keep-vars', '--secrets-file', file]);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
