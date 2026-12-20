// Run through scripts/check-worker.sh --collaboration against a fresh local D1.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
for (let attempt = 0; ; attempt++) {
  try {
    const response = await fetch(origin + '/api/auth/host-capabilities');
    assert.deepEqual(await response.json(), { selfHosted: false, collaboration: true, publishing: true });
    break;
  } catch (error) {
    if (attempt >= 60) throw error;
    await delay(500);
  }
}
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
try {
  const owner = await browser.newContext({ baseURL: origin });
  const guest = await browser.newContext({ baseURL: origin });
  const post = async (context, path, data, headers) => {
    const res = await context.request.post('/api/' + path, { data, headers });
    assert.ok(res.ok(), path + ' ' + res.status() + ' ' + (res.ok() ? '' : await res.text()));
    return res.json();
  };
  const account = { email: 'owner@example.test', password: crypto.randomUUID() };
  const editor = { email: 'editor@example.test', password: crypto.randomUUID() };
  await post(owner, 'auth/setup', { ...account, mode: 'local' });
  await post(owner, 'auth/login', account);
  const { user } = await post(owner, 'auth/admin/users', editor);
  await post(guest, 'auth/login', { ...editor, newPassword: crypto.randomUUID() });
  const updatePath = '/api/auth/admin/server-update';
  const updateStatus = await (await owner.request.get(updatePath)).json();
  assert.equal(updateStatus.host, 'workers');
  assert.equal(updateStatus.phase, 'disabled');
  assert.equal((await guest.request.get(updatePath)).status(), 403);
  const admin = await owner.newPage();
  await admin.goto('/admin#updates');
  await admin.locator('.admin-update-row').filter({ hasText: 'QUILT_UPDATE_REPOSITORY' }).waitFor();
  assert.equal(await admin.locator('.admin-update-row .admin-primary').count(), 0);
  await admin.close();
  console.log('Workers update panel identifies missing configuration and enforces admin access');
  const { workspace } = await post(owner, 'workspaces', { name: 'Live' });
  const bytes = Buffer.alloc(10 * 1024 * 1024);
  for (let offset = 0; offset < bytes.length; offset += 4096) bytes.writeUInt32BE(offset, offset);
  const upload = await owner.request.post('/api/upload', {
    headers: { 'X-Workspace-Id': workspace.id },
    multipart: { file: { name: 'attachment.png', mimeType: 'image/png', buffer: bytes } },
  });
  assert.equal(upload.status(), 200);
  const { url } = await upload.json();
  const fileResponse = await owner.request.get(url);
  assert.equal(fileResponse.headers()['content-type'], 'image/png');
  assert.ok(bytes.equals(await fileResponse.body()));
  assert.equal((await guest.request.get(url)).status(), 404);
  console.log('Private 10 MiB attachment round-tripped and remained private');
  const doc = await post(owner, 'pages', { title: 'Shared', type: 'doc', scope: 'personal' },
    { 'X-Workspace-Id': workspace.id });
  const path = '/api/pages/' + doc.id;
  await post(owner, 'pages/' + doc.id + '/sharing/people', { email: editor.email, permission: 'edit' });

  const a = await owner.newPage(), b = await guest.newPage();
  const errors = [];
  for (const page of [a, b]) {
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(error.message));
  }
  const saved = page => page.locator('.document-presence[data-state="saved"]').waitFor({ state: 'attached' });
  const field = page => page.locator('.quilt-editable').first();
  const append = async (page, text) => {
    await field(page).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(text);
  };
  const contains = (page, text) => page.waitForFunction(value =>
    document.querySelector('.quilt-editable')?.textContent?.includes(value), text);
  // Chromium can keep an established loopback WebSocket alive in offline mode.
  await a.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        if (this.url.includes('/api/collaboration/')) window.disconnectRoom = () => this.close();
      }
    };
  });
  await a.goto('/' + doc.id);
  await saved(a);
  await b.goto('/' + doc.id);
  await saved(b);
  await a.locator('.document-presence[data-count="2"]').waitFor({ state: 'attached' });
  console.log('Joined the same Worker room as two users');
  const stale = (await owner.request.get(path)).headers().etag;
  assert.ok(stale);
  await append(a, '시작');
  await contains(b, '시작');
  await Promise.all([append(a, ' Alice'), append(b, ' Bob')]);
  await Promise.all([contains(a, 'Bob'), contains(b, 'Alice'), saved(a), saved(b)]);
  assert.equal(await field(a).innerText(), await field(b).innerText());
  console.log('Concurrent edits converged');

  const rejoined = a.waitForEvent('websocket', socket => socket.url().includes('/api/collaboration/'));
  await owner.setOffline(true);
  await a.evaluate(() => window.disconnectRoom());
  await b.locator('.document-presence[data-count="1"]').waitFor({ state: 'attached' });
  await append(a, ' 오프라인');
  await append(b, ' 온라인');
  await saved(b);
  await owner.setOffline(false);
  await rejoined;
  await b.locator('.document-presence[data-count="2"]').waitFor({ state: 'attached' });
  await Promise.all([contains(a, '온라인'), contains(b, '오프라인'), saved(a), saved(b)]);
  const merged = await field(a).innerText();
  assert.equal(merged, await field(b).innerText());
  const read = await owner.request.get(path);
  assert.ok((await read.json()).content.includes(merged));
  assert.equal((await owner.request.put(path + '/content', {
    data: { content: '[]' }, headers: { 'If-Match': stale },
  })).status(), 409);
  assert.equal((await owner.request.post(path + '/content', { data: { content: '[]' } })).status(), 409);
  console.log('Reconnected, verified D1 content and rejected stale saves');
  const grant = path + '/sharing/people/' + user.id;
  assert.ok((await owner.request.put(grant, { data: { permission: 'view' } })).ok());
  await b.waitForFunction(() => !document.querySelector('.quilt-editable[contenteditable="true"]'));
  await append(a, ' 읽기');
  await b.getByText(merged + ' 읽기', { exact: true }).first().waitFor();
  assert.ok((await owner.request.delete(grant)).ok());
  await a.locator('.document-presence[data-count="1"]').waitFor({ state: 'attached' });
  assert.ok([403,404].includes((await guest.request.get(path)).status()));
  console.log('Live downgrade and revocation applied');
  await a.close();
  await b.close();
  const reopened = await owner.newPage();
  await reopened.goto('/' + doc.id);
  await saved(reopened);
  assert.equal(await field(reopened).innerText(), merged + ' 읽기');
  console.log('Reopened persisted document without duplicate text');
  const current = await owner.request.get(path);
  const raw = (await current.json()).content;
  const revision = await owner.request.put(path + '/content', {
    data: { content: raw.replace('시작', '갱신') }, headers: { 'If-Match': current.headers().etag },
  });
  assert.equal(revision.status(), 200);
  await contains(reopened, '갱신');
  const history = await (await owner.request.get('/api/history/' + doc.id)).json();
  const file = history.versions[0].filename;
  const restored = await post(owner, 'history/' + doc.id + '/version/' + file + '/restore',
    { contentUpdatedAt: history.contentUpdatedAt });
  assert.ok(restored.restored);
  await contains(reopened, '시작');
  assert.equal(await field(reopened).innerText(), merged + ' 읽기');
  console.log('Live REST changes and history restore converged');

  const setAccess = async access => {
    const response = await owner.request.put(path + '/sharing', { data: { access, permission: 'edit' } });
    assert.ok(response.ok());
  };
  await setAccess('link');
  const visitor = await browser.newPage({ baseURL: origin });
  await visitor.goto('/l/' + doc.id);
  await saved(visitor);
  await append(visitor, ' 방문자');
  await contains(reopened, '방문자');
  await saved(visitor);
  await setAccess('restricted');
  await reopened.locator('.document-presence[data-count="1"]').waitFor({ state: 'attached' });
  assert.equal((await visitor.request.get('/api/link-pages/' + doc.id)).status(), 404);
  assert.ok((await (await owner.request.get(path)).json()).content.includes('방문자'));
  console.log('Anonymous link edits persisted and link revocation disconnected the visitor');
  const empty = await post(owner, 'pages', { title: 'Convert', type: 'doc', scope: 'personal' },
    { 'X-Workspace-Id': workspace.id });
  const open = await owner.newPage();
  await open.goto('/' + empty.id);
  await saved(open);
  const convert = () => owner.request.post('/api/pages/' + empty.id + '/database', { data: { view: 'table' } });
  assert.equal((await convert()).status(), 409);
  await open.close();
  assert.equal((await (await convert()).json()).type, 'database');
  console.log('Database conversion waits for connected editors to leave');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
