import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium } from 'playwright';
import { createWorkspace } from '../../worker/src/db/workspaces';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'quilt-editor-browser-'));
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','편집자','owner@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '에디터 검증');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'document-editor-browser-fixture-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });

const runtimeErrors: string[] = [];

try {
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (context) => {
    await startSession(context, { userId: context.req.param('id'), createdAt: Date.now() });
    return context.text('ok');
  });
  const signIn = async (id: string) => {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
    const pair = response.headers.get('set-cookie')!.split(';')[0];
    const separator = pair.indexOf('=');
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, workspaceId }) => {
      localStorage.setItem('quilt.locale', 'ko');
      const key = `quilt.workspace.${id}`;
      if (!localStorage.getItem(key)) localStorage.setItem(key, workspaceId);
    }, { id, workspaceId: workspace.id });
    return context;
  };
  const owner = await signIn('owner');
  const request = async <T>(path: string, method = 'GET', data?: unknown, context = owner) => {
    const response = await context.request.fetch(`${origin}${path}`, {
      method, headers: { 'X-Workspace-Id': workspace.id }, ...(data === undefined ? {} : { data }),
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const makePage = (title: string, fields: Partial<Page> = {}, context = owner) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields }, context);
  const doc = await makePage('블록 키보드 검증');
  const page = await owner.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  await page.goto(`${origin}/${doc.id}`);
  const body = page.locator('.quilt-editor');
  const blocks = body.locator('.quilt-block');
  const editable = body.locator('.quilt-editable');
  const press = (key: string) => page.keyboard.press(key);
  const type = (text: string) => page.keyboard.type(text);
  const at = async (index: number, kind: string, text: string) => {
    assert.equal(await blocks.nth(index).getAttribute('data-type'), kind);
    assert.equal(await editable.nth(index).textContent(), text);
  };
  await editable.first().click();
  await type('#### Heading');
  await at(0, 'heading', 'Heading');
  assert.equal(await blocks.first().getAttribute('data-level'), '4');
  assert.equal(await editable.first().evaluate((el) => getComputedStyle(el).fontSize), '18px');
  assert.equal(await blocks.first().evaluate((el) => Math.round(el.getBoundingClientRect().height)), 51);
  await press('Home');
  await press('Enter');
  await at(0, 'paragraph', '');
  await at(1, 'heading', 'Heading');
  await type('X');
  await at(1, 'heading', 'XHeading');
  await press('Backspace');
  await press('End');
  await press('Enter');
  await type('[] task');
  await press('ControlOrMeta+Enter');
  const task = body.getByRole('checkbox', { name: 'task' });
  assert.ok(await task.isChecked());
  await press('Enter');
  await at(3, 'checkListItem', '');
  await press('Enter');
  await type('+ bullet');
  await at(3, 'bulletListItem', 'bullet');
  await press('Enter');
  await press('Enter');
  await type('1) number');
  await at(4, 'numberedListItem', 'number');
  await press('Enter');
  await press('Enter');
  await type('| quote');
  await at(5, 'quote', 'quote');
  assert.deepEqual(await blocks.evaluateAll((nodes) => nodes.map((node) =>
    Math.round(node.getBoundingClientRect().height))), [40, 51, 35, 30, 35, 40]);
  await press('Enter');
  await type('abcdef');
  await press('ArrowLeft');
  await press('ArrowLeft');
  await press('Shift+ArrowLeft');
  await press('Shift+ArrowLeft');
  await press('Enter');
  await at(6, 'paragraph', 'ab');
  await at(7, 'paragraph', 'ef');
  await press('ControlOrMeta+z');
  await at(6, 'paragraph', 'abcdef');
  assert.equal(await blocks.count(), 7);
  await editable.nth(6).press('ControlOrMeta+Shift+z');
  await at(7, 'paragraph', 'ef');
  await editable.nth(7).press('Home');
  await press('Backspace');
  await type('X');
  await at(6, 'paragraph', 'abXef');
  await press('Enter');
  await editable.nth(6).press('End');
  await press('Delete');
  await at(6, 'paragraph', 'abXef');
  for (const [digit, kind] of ['paragraph', 'heading', 'heading', 'heading', 'checkListItem', 'bulletListItem', 'numberedListItem'].entries()) {
    await press(`ControlOrMeta+Alt+Digit${digit}`);
    await at(6, kind, 'abXef');
  }
  await press('ControlOrMeta+Alt+Digit0');
  await press('Shift+ArrowLeft');
  await editable.nth(6).evaluate((el) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '한글\r\n마지막');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await at(6, 'paragraph', 'ab한글');
  await at(7, 'paragraph', '마지막ef');
  await type('!');
  await at(7, 'paragraph', '마지막!ef');
  await editable.last().dispatchEvent('compositionstart', { data: '' });
  await press('Enter');
  await editable.last().dispatchEvent('compositionend', { data: '' });
  assert.equal(await blocks.count(), 8);
  await editable.last().press('End');
  await press('Enter');
  await type('/heading 4');
  const query = page.getByRole('combobox', { name: '검색어를 입력하세요' });
  assert.equal(await query.inputValue(), 'heading 4');
  await query.press('Enter');
  await blocks.last().locator('.quilt-heading-4').waitFor();
  await page.keyboard.insertText('마무리');
  await at(8, 'heading', '마무리');
  const peer = await owner.newPage();
  await peer.goto(page.url());
  await peer.locator('.quilt-heading-4').filter({ hasText: '마무리' }).waitFor({ timeout: 5000 });
  await page.reload();
  await task.waitFor();
  assert.ok(await task.isChecked());
  await at(8, 'heading', '마무리');
  assert.equal(await blocks.last().getAttribute('data-level'), '4');
  await editable.last().press('End');
  await press('Enter');
  await type('line');
  await press('Shift+Enter');
  await type('two');
  await at(9, 'paragraph', 'line\ntwo');
  assert.equal(await blocks.count(), 10);
  await press('ControlOrMeta+k');
  await page.getByRole('dialog', { name: '워크스페이스 검색' }).waitFor();
  await press('Escape');
  assert.deepEqual(runtimeErrors, []);
  console.log('Verified block shortcuts, heading levels, task state, selection replacement, join, paste, IME guard, peer and reload.');
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
