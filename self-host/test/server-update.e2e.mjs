// Run from self-host after building the client, supervisor and release bundle.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';

const temp = mkdtempSync(join(tmpdir(), 'quilt-upgrade-'));
const site = join(temp, 'site'), data = join(temp, 'data'), fixture = join(temp, 'release');
cpSync('../client/dist', site, { recursive: true });
const versionFile = join(site, 'version.json');
const manifest = JSON.parse(readFileSync(versionFile, 'utf8'));
writeFileSync(versionFile, JSON.stringify({ ...manifest, version: '0.0.1' }));
writeFileSync(fixture, 'missing');
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
listener.close();
const origin = 'http://127.0.0.1:' + port;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
const start = () => spawn(process.execPath, ['--import', resolve('test/release-fixture.mjs'), 'dist/supervisor.mjs'], {
  stdio: 'inherit',
  env: {
    PATH: process.env.PATH, HOST: '127.0.0.1', PUBLIC_ORIGIN: origin, PORT: String(port),
    MIGRATIONS_DIR: resolve('../worker/migrations'), CLIENT_DIR: site, DATA_DIR: data,
    QUILT_UPDATE_REPOSITORY: 'test/quilt', FIXTURE_FILE: fixture,
  },
});
let server = start();
const stop = async () => {
  if (server.exitCode !== null || server.signalCode) return;
  const closed = once(server, 'exit');
  server.kill('SIGTERM');
  await closed;
};
const ready = async () => {
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error('Server stopped');
    if (await fetch(origin + '/healthz').then(r => r.ok).catch(() => false)) return;
    await wait(100);
  }
  throw new Error('Server not ready');
};
try {
  await ready();
  const page = await browser.newPage({ baseURL: origin, locale: 'ko-KR' });
  const path = '/api/auth/admin/server-update';
  const owner = { email: 'owner@example.test', password: crypto.randomUUID() };
  const post = (url, input) => page.request.post(url, { data: input, headers: { Origin: origin } });
  assert.equal((await page.request.get(path)).status(), 401);
  assert.ok((await post('/api/auth/setup', { ...owner, mode: 'local' })).ok());
  assert.ok((await post('/api/auth/login', owner)).ok());
  const { workspace } = await (await post('/api/workspaces', { name: 'Preserve me' })).json();
  assert.equal((await page.request.post(path, { data: { version: manifest.version } })).status(), 403);
  assert.equal((await post(path, { version: 'main' })).status(), 400);
  const member = { email: 'member@example.test', password: crypto.randomUUID() };
  assert.ok((await post('/api/auth/admin/users', member)).ok());
  const guest = await browser.newContext({ baseURL: origin });
  assert.ok((await guest.request.post('/api/auth/login', { data: { ...member, newPassword: crypto.randomUUID() } })).ok());
  assert.equal((await guest.request.post(path, { data: { version: manifest.version }, headers: { Origin: origin } })).status(), 403);
  assert.ok((await guest.request.post('/api/workspaces', { data: { name: 'Member' }, headers: { Origin: origin } })).ok());
  const memberPage = await guest.newPage();
  let memberChecks = 0;
  memberPage.on('request', req => { if (req.url().includes(path)) memberChecks++; });
  await memberPage.goto('/');
  await memberPage.locator('.workspace-credit').waitFor();
  assert.equal(memberChecks, 0);
  await guest.close();
  await page.goto('/admin');
  await page.locator('.admin-dashboard-actions button').first().click();
  await page.waitForURL(origin + '/admin#updates');
  await page.getByText('저장소에서 설치할 정식 릴리스를 찾지 못했습니다.').waitFor();
  writeFileSync(fixture, 'bad-digest');
  await page.locator('.admin-update-check').click();
  await page.locator('.admin-update-row .admin-primary').waitFor();
  const popup = page.locator('.quilt-update');
  const check = () => page.waitForResponse(r => r.url().includes(path) && r.request().method() === 'GET');
  await Promise.all([check(), page.goto('/')]);
  await popup.getByText('Quilt 업데이트가 있습니다').waitFor();
  assert.match(await popup.innerText(), /v0\.0\.1.*→/);
  assert.ok((await popup.innerText()).includes('v' + manifest.version));
  await popup.getByRole('button', { name: '나중에' }).click();
  await Promise.all([check(), page.reload()]);
  assert.equal(await popup.count(), 0);
  await page.goto('/admin#updates');
  await page.locator('.admin-update-row').waitFor();

  const button = page.getByRole('button', { name: '서버 업데이트', exact: true });
  await button.waitFor();
  assert.ok((await page.locator('.admin-update-row strong').innerText()).includes('v' + manifest.version));
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.setViewportSize({ width: 1280, height: 800 });
  const failure = page.getByText('업데이트하지 못했습니다.', { exact: false });
  for (const mode of ['bad-digest', 'broken', 'ok']) {
    writeFileSync(fixture, mode);
    if (mode === 'ok') {
      // A new admin tab can install directly from the notice.
      await page.evaluate(() => sessionStorage.removeItem('quilt.server.later'));
      let installs = 0;
      page.on('request', req => { if (req.url().includes(path) && req.method() === 'POST') installs++; });
      await page.goto('/');
      await popup.getByRole('button', { name: '서버 업데이트' }).click();
      await popup.getByText('서버 업데이트가 완료됐습니다.').waitFor();
      assert.equal(installs, 1);
      await Promise.all([check(), popup.getByRole('button', { name: '새로고침' }).click()]);
      assert.equal(await popup.count(), 0);
    } else await button.click();
    if (mode !== 'ok') {
      await failure.waitFor({ state: 'hidden' });
      await failure.waitFor();
    }
    const response = await page.request.get('/api/workspaces');
    assert.ok(response.ok() && (await response.json()).workspaces.some(w => w.id === workspace.id));
    console.log('Checked', mode, 'with existing workspace and session');
  }
  assert.equal(readdirSync(join(data, '.quilt-updates')).filter(name => name.startsWith('backup-')).length, 2);
  await stop();
  server = start();
  await ready();
  assert.equal((await (await page.request.get(path)).json()).current, manifest.version);
  assert.equal((await (await page.request.get('/version.json')).json()).version, manifest.version);
  console.log('Installed version survived a full supervisor restart');
} finally {
  await stop();
  await browser.close();
  rmSync(temp, { recursive: true, force: true });
}
