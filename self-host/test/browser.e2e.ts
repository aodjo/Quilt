import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv } from '../../worker/src/types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'quilt-browser-'));
const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
db.sqlite.exec(`
  INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
    ('owner','owner','Owner','owner@example.test',1,1,1), ('member','member','Member','member@example.test',1,1,1),
    ('admin','admin','Administrator','admin@example.test',1,1,1);
  INSERT INTO teams(id,name,owner_id,created_at,updated_at) VALUES ('team','Team','owner',1,1);
  INSERT INTO team_members(team_id,user_id,joined_at) VALUES ('team','owner',1),('team','member',1);
  INSERT INTO pages_meta(id,title,type,scope,owner_id,team_id,created_at,updated_at) VALUES ('doc','공동 편집 검증','doc','team','owner','team',1,1);
`);
db.sqlite.prepare("INSERT INTO page_content VALUES ('doc','doc',?,1)").run(JSON.stringify([{ id: 'first', type: 'paragraph', props: {}, content: [{ type: 'text', text: '시작', styles: {} }], children: [] }]));
const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(db, new FileBucket(join(directory, 'uploads')), { SESSION_SECRET: 'browser-test-secret-with-at-least-32-characters', PUBLIC_ORIGIN: origin, ADMIN_EMAIL: 'admin@example.test' }, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch)); host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
const errors: string[] = [];
const responses: Array<{ url: string; status: number; body: string }> = [];
try {
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async c => { await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() }); return c.text('ok'); });
  const contexts = await Promise.all(['owner', 'member', 'admin'].map(async id => {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
    const pair = response.headers.get('set-cookie')!.split(';')[0], at = pair.indexOf('=');
    const context = await browser.newContext({ locale: 'ko-KR', viewport: { width: 1280, height: 900 } });
    await context.addCookies([{ name: pair.slice(0, at), value: decodeURIComponent(pair.slice(at + 1)), url: origin }]);
    return context;
  }));
  const admin = await contexts[2].newPage();
  admin.on('pageerror', error => errors.push(error.message));
  await admin.goto(origin);
  await admin.locator('.home-welcome').waitFor();
  assert.equal(await admin.locator('.admin-dashboard-page').count(), 0);
  assert.equal((await admin.locator('.home-welcome').innerText()).includes('접근 권한은'), false);
  await admin.getByRole('button', { name: '+ 새 페이지', exact: true }).click();
  const adminEditor = admin.locator('.quilt-editable').first();
  await adminEditor.waitFor();
  const adminDocument = new URL(admin.url()).pathname;
  await adminEditor.click(); await admin.keyboard.insertText('관리자도 문서를 작성합니다');
  await admin.waitForFunction(() => document.querySelector('.collaboration-status')?.textContent?.includes('1명'));
  await admin.reload();
  await admin.getByText('관리자도 문서를 작성합니다', { exact: true }).waitFor();
  await admin.goto(`${origin}/admin`);
  await admin.getByRole('heading', { name: 'Admin Dashboard', exact: true }).waitFor();
  await admin.reload();
  const ssoPanel = admin.locator('section').filter({ has: admin.getByRole('heading', { name: 'Google 로그인', exact: true }) });
  await admin.getByRole('textbox', { name: '화이트리스트', exact: true }).fill('New@EXAMPLE.TEST\n@company.test');
  await admin.getByRole('textbox', { name: '블랙리스트', exact: true }).fill('blocked@other.test\n@denied.test');
  const savedPolicy = admin.waitForResponse(response => response.url().endsWith('/api/auth/admin/sso-config') && response.request().method() === 'PUT');
  await ssoPanel.getByRole('button', { name: '저장', exact: true }).click();
  assert.equal((await savedPolicy).status(), 200);
  await admin.reload();
  await admin.getByRole('textbox', { name: '화이트리스트', exact: true }).waitFor();
  assert.equal(await admin.getByRole('textbox', { name: '화이트리스트', exact: true }).inputValue(), 'new@example.test\n@company.test');
  assert.equal(await admin.getByRole('textbox', { name: '블랙리스트', exact: true }).inputValue(), 'blocked@other.test\n@denied.test');
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  await ssoPanel.screenshot({ path: join(root, '.playwright-mcp/admin-access-lists.png') });
  console.log('Verified: admin edits and saves whitelist and blacklist; normalized policy survives browser reload');
  await admin.getByRole('button', { name: '사이트로 돌아가기', exact: true }).click();
  await admin.waitForURL(`${origin}/`);
  await admin.locator('.home-welcome').waitFor();
  await admin.goto(`${origin}${adminDocument}`);
  await admin.getByText('관리자도 문서를 작성합니다', { exact: true }).waitFor();
  console.log('Verified: administrator can create, edit and reload documents; only /admin opens the dashboard and its return button opens the workspace');

  const visitor = await contexts[1].newPage();
  visitor.on('pageerror', error => errors.push(error.message));
  const adminRequests: string[] = [];
  visitor.on('request', request => { if (request.url().includes('/api/auth/admin/')) adminRequests.push(request.url()); });
  await visitor.goto(`${origin}/admin`);
  await visitor.waitForURL(`${origin}/`);
  await visitor.locator('.home-welcome').waitFor();
  assert.equal(await visitor.locator('.admin-dashboard-page').count(), 0);
  assert.deepEqual(adminRequests, []);
  assert.equal((await contexts[1].request.get(`${origin}/api/auth/admin/overview`)).status(), 403);
  await visitor.close();
  const anonymousContext = await browser.newContext(), anonymous = await anonymousContext.newPage();
  await anonymous.goto(`${origin}/admin`);
  await anonymous.waitForURL(`${origin}/login`);
  assert.equal((await anonymousContext.request.get(`${origin}/api/auth/admin/overview`)).status(), 401);
  await anonymousContext.close();
  console.log('Verified: ordinary users cannot open the dashboard; signed-out visitors go to login; admin API still rejects both');

  const a = await contexts[0].newPage(), b = await contexts[1].newPage();
  a.on('response', async response => {
    if (response.url().includes('/publication')) responses.push({ url: response.url(), status: response.status(), body: await response.text() });
  });
  for (const page of [a, b]) page.on('pageerror', error => errors.push(error.message));
  await Promise.all([a.goto(`${origin}/doc`), b.goto(`${origin}/doc`)]);
  const ea = a.locator('.quilt-editable').first(), eb = b.locator('.quilt-editable').first();
  await ea.waitFor(); await eb.waitFor();
  await ea.click(); await a.keyboard.press('End'); await a.keyboard.insertText(' 소유자');
  await b.waitForFunction(() => document.querySelector('.quilt-editable')?.textContent?.includes('소유자'));
  await eb.click(); await b.keyboard.press('End');
  await Promise.all([a.keyboard.insertText(' A'), b.keyboard.insertText(' B')]);
  await a.waitForFunction(() => document.querySelector('.quilt-editable')?.textContent?.includes(' B'));
  await b.waitForFunction(() => document.querySelector('.quilt-editable')?.textContent?.includes(' A'));
  assert.equal(await ea.innerText(), await eb.innerText());
  console.log('Verified: two authenticated browsers merge simultaneous input');

  await contexts[0].setOffline(true);
  await ea.click(); await a.keyboard.press('End'); await a.keyboard.insertText(' 오프라인');
  await eb.click(); await b.keyboard.press('End'); await b.keyboard.insertText(' 온라인');
  await contexts[0].setOffline(false);
  await a.waitForFunction(() => document.querySelector('.quilt-editable')?.textContent?.includes('온라인'));
  await b.waitForFunction(() => document.querySelector('.quilt-editable')?.textContent?.includes('오프라인'));
  assert.equal(await ea.innerText(), await eb.innerText());
  console.log('Verified: offline and remote changes merge after reconnect');

  await ea.click(); await a.keyboard.press('End');
  await ea.dispatchEvent('compositionstart', { data: '' });
  await a.keyboard.insertText(' 한글');
  await eb.click(); await b.keyboard.press('End'); await b.keyboard.insertText(' 원격');
  await b.waitForTimeout(100);
  assert.equal((await ea.innerText()).includes('원격'), false);
  await ea.dispatchEvent('compositionend', { data: '한글' });
  await a.waitForFunction(() => document.querySelector('.quilt-editable')?.textContent?.includes('원격'));
  await b.waitForFunction(() => document.querySelector('.quilt-editable')?.textContent?.includes('한글'));
  assert.equal(await ea.innerText(), await eb.innerText());
  console.log('Verified: composition event sequence preserves local Korean text and remote text');

  await ea.click(); await a.keyboard.press('End'); await a.keyboard.press('Enter');
  const second = a.locator('.quilt-editable').nth(1); await second.waitFor(); await second.click();
  await a.keyboard.insertText('두 번째 블록');
  await b.waitForFunction(() => [...document.querySelectorAll('.quilt-editable')].some(el => el.textContent?.includes('두 번째 블록')));
  await a.waitForFunction(() => document.querySelector('[role="status"]')?.textContent?.includes('2명'));
  await a.getByRole('button', { name: '웹 공유', exact: true }).click();
  await a.getByRole('button', { name: '웹에 게시', exact: true }).click();
  const link = a.getByRole('textbox', { name: '공개 링크' }); await link.waitFor();
  const url = await link.inputValue();
  const publicContext = await browser.newContext({ locale: 'ko-KR' }), publicPage = await publicContext.newPage();
  publicPage.on('pageerror', error => errors.push(error.message));
  await publicPage.goto(url); await publicPage.getByText('두 번째 블록', { exact: true }).waitFor();
  assert.equal(await publicPage.locator('[contenteditable]').count(), 0);
  assert.ok((await publicPage.locator('article').innerText()).includes('한글'));
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  await publicPage.screenshot({ path: join(root, '.playwright-mcp/self-host-public.png'), fullPage: true });
  await a.getByRole('button', { name: '공개 중단', exact: true }).click();
  await a.getByRole('button', { name: '웹에 게시', exact: true }).waitFor();
  await publicPage.reload(); await publicPage.getByText('공개되지 않았거나 공유가 중단된 페이지입니다.').waitFor();
  console.log('Verified: anonymous published page and immediate unpublishing');
  await a.getByRole('button', { name: '취소', exact: true }).click();
  await a.screenshot({ path: join(root, '.playwright-mcp/self-host-editor.png'), fullPage: true });
  await b.reload(); await b.getByText('두 번째 블록', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Verified: reload restores persisted collaboration state; no browser runtime errors');
} catch (error) {
  console.error('Browser runtime errors:', errors);
  console.error('Publication responses:', responses);
  for (const context of browser.contexts()) for (const page of context.pages()) {
    console.error('Page:', page.url(), (await page.locator('body').innerText()).slice(-1500));
  }
  throw error;
} finally {
  await browser.close(); host.rooms.close();
  await new Promise<void>(resolve => server.close(() => resolve())); db.close(); rmSync(directory, { recursive: true, force: true });
}
