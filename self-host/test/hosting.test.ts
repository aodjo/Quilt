import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import type { AppEnv, Bindings } from '../../worker/src/types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';
import { Y, applyBlocks, captureDocument, readBlocks } from '../shared/document';

const SECRET = 'integration-test-secret-32-characters-long';
const blocks = [
  {
    id: 'one',
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text: 'hello', styles: {} }],
    children: [],
  },
];
async function cookie(env: Bindings, userId: string) {
  const auth = new Hono<AppEnv>();
  auth.get('/', async (c) => {
    await startSession(c, { userId, createdAt: Date.now() });
    return c.json({ ok: true });
  });
  const res = await auth.request('http://localhost/', undefined, env);
  return res.headers.get('set-cookie')!.split(';')[0];
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-host-test-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite.exec(`
    INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
      ('owner','owner','Owner','owner@example.test',1,1,1), ('member','member','Member','member@example.test',1,1,1), ('other','other','Other','other@example.test',1,1,1);
    INSERT INTO teams(id,name,owner_id,created_at,updated_at) VALUES ('team','Team','owner',1,1);
    INSERT INTO team_members(team_id,user_id,joined_at) VALUES ('team','owner',1),('team','member',1);
    INSERT INTO pages_meta(id,title,type,scope,owner_id,team_id,created_at,updated_at) VALUES
      ('doc','Shared doc','doc','team','owner','team',1,1), ('private','Private doc','doc','personal','owner',NULL,1,1);
  `);
  db.sqlite
    .prepare("INSERT INTO page_content VALUES (?,'doc',?,1)")
    .run('doc', JSON.stringify(blocks));
  const bucket = new FileBucket(join(directory, 'uploads'));
  return {
    db,
    bucket,
    directory,
    clean() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
test('self-hosted API preserves sessions, pages and uploaded bytes across restart', async () => {
  const f = fixture();
  let host = createHost(f.db, f.bucket, { SESSION_SECRET: SECRET }, '/nonexistent');
  try {
    const session = await cookie(host.bindings, 'owner');
    const req = (path: string, init: RequestInit = {}) =>
      host.fetch(
        new Request(`http://localhost${path}`, {
          ...init,
          headers: { cookie: session, ...init.headers },
        }),
      );
    assert.equal((await req('/api/auth/me')).status, 200);
    assert.equal(
      ((await (await req('/api/pages/doc')).json()) as { title: string }).title,
      'Shared doc',
    );
    const created = await req('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'doc', scope: 'personal' }),
    });
    assert.equal(created.status, 200);
    const page = (await created.json()) as { id: string };
    assert.equal(
      (
        await req(`/api/pages/${page.id}/content`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: JSON.stringify(blocks) }),
        })
      ).status,
      200,
    );
    await f.bucket.put('test.png', new Blob([new Uint8Array([137, 80, 78, 71])]).stream(), {
      httpMetadata: { contentType: 'image/png' },
    });
    await host.rooms.close();
    f.db.close();
    const reopened = new SqliteDatabase(
      join(f.directory, 'quilt.sqlite'),
      resolve('../worker/migrations'),
    );
    host = createHost(reopened, f.bucket, { SESSION_SECRET: SECRET }, '/nonexistent');
    assert.equal(
      ((await (await req(`/api/pages/${page.id}`)).json()) as { content: string }).content,
      JSON.stringify(blocks),
    );
    const upload = await req('/uploads/test.png');
    assert.deepEqual([...new Uint8Array(await upload.arrayBuffer())], [137, 80, 78, 71]);
    assert.equal(upload.headers.get('content-type'), 'image/png');
    await host.rooms.close();
    reopened.close();
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});
test('web publication is anonymous, explicit, owner-controlled and immediately revocable', async () => {
  const f = fixture(),
    host = createHost(f.db, f.bucket, { SESSION_SECRET: SECRET }, '/nonexistent');
  try {
    const owner = await cookie(host.bindings, 'owner'),
      member = await cookie(host.bindings, 'member');
    const endpoint = 'http://localhost/api/hosting/pages/doc/publication';
    const publish = (session: string) =>
      host.fetch(
        new Request(endpoint, {
          method: 'PUT',
          headers: { cookie: session, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Public title', content: JSON.stringify(blocks) }),
        }),
      );
    assert.equal((await publish(member)).status, 404);
    assert.equal((await publish('')).status, 401);
    const result = await publish(owner);
    assert.equal(result.status, 200);
    const publication = ((await result.json()) as { publication: { slug: string } }).publication;
    const publicURL = `http://localhost/api/public/${publication.slug}`;
    const read = await host.fetch(new Request(publicURL));
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as { title: string }).title, 'Public title');
    assert.equal(read.headers.get('cache-control'), 'no-store');
    assert.equal((await host.fetch(new Request('http://localhost/api/pages/private'))).status, 401);
    assert.equal(
      (await host.fetch(new Request(endpoint, { method: 'DELETE', headers: { cookie: member } })))
        .status,
      404,
    );
    assert.equal(
      (await host.fetch(new Request(endpoint, { method: 'DELETE', headers: { cookie: owner } })))
        .status,
      200,
    );
    assert.equal((await host.fetch(new Request(publicURL))).status, 404);
  } finally {
    await host.rooms.close();
    f.clean();
  }
});
test('SQLite batch rolls back every write when a later statement fails', async () => {
  const f = fixture();
  try {
    await assert.rejects(
      f.db.batch([
        f.db.prepare("UPDATE pages_meta SET title='Changed' WHERE id='doc'"),
        f.db.prepare('INSERT INTO no_such_table VALUES (1)'),
      ]),
    );
    assert.equal(
      f.db.sqlite.prepare("SELECT title FROM pages_meta WHERE id='doc'").get()!.title,
      'Shared doc',
    );
  } finally {
    f.clean();
  }
});
test('first-run OAuth configuration invites only the configured administrator', async () => {
  const f = fixture();
  const config = {
    SESSION_SECRET: SECRET,
    GOOGLE_CLIENT_ID: 'test-client',
    GOOGLE_CLIENT_SECRET: 'test-secret',
    ADMIN_EMAIL: 'admin@example.test',
  };
  const host = createHost(f.db, f.bucket, config, '/nonexistent');
  try {
    const admin = f.db.sqlite
      .prepare("SELECT email_verified,google_sub FROM users WHERE email='admin@example.test'")
      .get()!;
    assert.equal(admin.email_verified, 0);
    assert.equal(admin.google_sub, null);
    const status = await host.fetch(new Request('http://localhost/api/auth/sso-status'));
    assert.equal(((await status.json()) as { google: boolean }).google, true);
    f.db.sqlite.prepare("UPDATE app_config SET value_json='{}' WHERE config_key='sso'").run();
    const second = createHost(f.db, f.bucket, config, '/nonexistent');
    const disabled = await second.fetch(new Request('http://localhost/api/auth/sso-status'));
    assert.equal(((await disabled.json()) as { google: boolean }).google, false);
    await second.rooms.close();
  } finally {
    await host.rooms.close();
    f.clean();
  }
});
test('plaintext search filters ownership and team membership before returning snippets', async () => {
  const f = fixture(),
    host = createHost(f.db, f.bucket, { SESSION_SECRET: SECRET }, '/nonexistent');
  try {
    const owner = await cookie(host.bindings, 'owner'),
      outsider = await cookie(host.bindings, 'other');
    const search = async (session: string) =>
      (await (
        await host.fetch(
          new Request('http://localhost/api/search?q=Private', { headers: { cookie: session } }),
        )
      ).json()) as { results: Array<{ id: string }> };
    assert.equal((await search(owner)).results[0].id, 'private');
    assert.deepEqual((await search(outsider)).results, []);
  } finally {
    await host.rooms.close();
    f.clean();
  }
});

class Client {
  socket: WebSocket;
  doc = new Y.Doc();
  synced: Promise<void>;
  messages: Array<Record<string, unknown>> = [];
  constructor(url: string, origin: string, session: string) {
    this.socket = new WebSocket(url, { headers: { origin, cookie: session } });
    this.synced = new Promise((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        this.messages.push(message);
        if (message.type === 'sync' || message.type === 'update')
          Y.applyUpdate(this.doc, Buffer.from(message.update, 'base64'));
        if (message.type === 'sync') resolve();
      });
    });
  }
  send(sequence: number) {
    this.socket.send(
      JSON.stringify({
        type: 'update',
        update: Buffer.from(Y.encodeStateAsUpdate(this.doc)).toString('base64'),
        sequence,
      }),
    );
  }
  async ack(sequence: number) {
    const deadline = Date.now() + 5000;
    while (!this.messages.some((m) => m.type === 'ack' && m.sequence === sequence)) {
      if (Date.now() > deadline) throw new Error('No durable save acknowledgement');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
test('history uses stored timestamps across legacy and collaborative filenames and returns readable content only to authorized editors', async () => {
  const f = fixture(),
    host = createHost(f.db, f.bucket, { SESSION_SECRET: SECRET }, '/nonexistent');
  try {
    const old = Date.UTC(2020, 0, 1),
      recent = Date.UTC(2026, 9, 29);
    const insert = f.db.sqlite.prepare('INSERT INTO page_history VALUES (?,?,?,?)');
    insert.run('doc', '2020-01-01T00-00-00-000Z.md', 'old document', old);
    insert.run('doc', `${recent}.json`, JSON.stringify(blocks), recent);
    const session = await cookie(host.bindings, 'owner');
    const req = (path: string, auth = session) =>
      host.fetch(
        new Request(`http://localhost/api/history/${path}`, { headers: { cookie: auth } }),
      );
    const result = (await (await req('doc')).json()) as {
      updatedAt: number;
      contentUpdatedAt: number;
      versions: Array<{ filename: string; createdAt: number; date: string }>;
    };
    assert.equal(result.updatedAt, 1);
    assert.equal(result.contentUpdatedAt, 1);
    assert.deepEqual(
      result.versions.map((version) => version.createdAt),
      [recent, old],
    );
    assert.equal(result.versions[0].date, new Date(recent).toISOString());
    const version = (await (await req(`doc/version/${recent}.json`)).json()) as {
      content: string;
      createdAt: number;
    };
    assert.equal(version.content, JSON.stringify(blocks));
    assert.equal(version.createdAt, recent);
    assert.equal((await req('doc', '')).status, 401);
    assert.equal((await req('doc', await cookie(host.bindings, 'other'))).status, 403);
    assert.equal((await req('doc/version/missing.json')).status, 404);
    const restore = (contentUpdatedAt: number) => host.fetch(new Request(
      'http://localhost/api/history/doc/version/2020-01-01T00-00-00-000Z.md/restore', {
        method: 'POST', headers: { cookie: session, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentUpdatedAt }),
      },
    ));
    const restoreResponse = await restore(result.contentUpdatedAt);
    assert.equal(restoreResponse.status, 200, await restoreResponse.clone().text());
    const restored = await restoreResponse.json() as { restored: boolean; updatedAt: number };
    assert.equal(restored.restored, true);
    assert.ok(restored.updatedAt > result.contentUpdatedAt);
    const stored = f.db.sqlite.prepare("SELECT content FROM page_content WHERE page_id='doc'").get()!;
    assert.equal(stored.content, 'old document');
    const noChange = await restore(restored.updatedAt);
    assert.equal(noChange.status, 200);
    assert.deepEqual(await noChange.json(), { restored: false, updatedAt: restored.updatedAt });
  } finally {
    await host.rooms.close();
    f.clean();
  }
});

test('history restore checks the saved revision and permission, saves an undo version, and updates open peers', async () => {
  const f = fixture(), server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const host = createHost(f.db, f.bucket, { SESSION_SECRET: SECRET, PUBLIC_ORIGIN: origin }, '/nonexistent');
  server.on('request', getRequestListener(host.fetch));
  host.rooms.attach(server, origin);
  const clients: Client[] = [];
  try {
    const archiveFilename = '2020-01-01T00-00-00-000Z.md';
    const archiveText = 'Recovered Markdown paragraph';
    const archiveContent = `# Archived heading\n\n${archiveText}`;
    f.db.sqlite.prepare('INSERT INTO page_history VALUES (?,?,?,?)')
      .run('doc', archiveFilename, archiveContent, Date.UTC(2020, 0, 1));
    const owner = await cookie(host.bindings, 'owner'), member = await cookie(host.bindings, 'member'),
      other = await cookie(host.bindings, 'other');
    const request = (path: string, session = owner, method = 'GET', body?: unknown) => host.fetch(
      new Request(`${origin}${path}`, {
        method,
        headers: { cookie: session, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const historyPath = '/api/history/doc';
    const listHistory = async () => {
      const response = await request(historyPath);
      assert.equal(response.status, 200);
      return await response.json() as { contentUpdatedAt: number; versions: Array<{ filename: string }> };
    };
    const readContent = async (path: string) => {
      const response = await request(path);
      assert.equal(response.status, 200);
      return (await response.json() as { content: string }).content;
    };
    const restore = (filename: string, contentUpdatedAt: number, session = owner) =>
      request(`${historyPath}/version/${filename}/restore`, session, 'POST', { contentUpdatedAt });
    const editorUrl = `${origin.replace('http:', 'ws:')}/api/collaboration/doc`;
    const first = new Client(editorUrl, origin, owner), second = new Client(editorUrl, origin, member);
    clients.push(first, second);
    await Promise.all([first.synced, second.synced]);
    const previousRevision = (await listHistory()).contentUpdatedAt;
    assert.equal(previousRevision, 1);
    assert.equal(await readContent(`${historyPath}/version/${archiveFilename}`), archiveContent);
    const newText = 'Latest saved edit, retained even when restored a second later';
    const snapshot = captureDocument(first.doc);
    applyBlocks(first.doc, snapshot, [
      { ...snapshot.blocks[0], content: [{ type: 'text', text: newText, styles: {} }] },
    ]);
    first.send(1);
    await first.ack(1);
    const waitForText = async (client: Client, expected: string) => {
      const deadline = Date.now() + 5000;
      while (!readBlocks(client.doc).some(({ content }) => content.some((part) => 'text' in part && part.text === expected))) {
        if (Date.now() > deadline) assert.fail(`Open peer did not receive ${expected}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(client.socket.readyState, WebSocket.OPEN);
    };
    await waitForText(second, newText);
    const latestContent = await readContent('/api/pages/doc');
    const beforeRestore = await listHistory();
    assert.ok(beforeRestore.contentUpdatedAt > previousRevision);
    assert.equal((await restore(archiveFilename, previousRevision)).status, 409);
    assert.equal((await restore('missing-version.json', beforeRestore.contentUpdatedAt)).status, 404);
    assert.equal((await restore(archiveFilename, beforeRestore.contentUpdatedAt, '')).status, 401);
    const sharingPath = '/api/pages/doc/sharing';
    const peoplePath = `${sharingPath}/people`;
    assert.equal((await request(peoplePath, owner, 'POST', { email: 'member@example.test', permission: 'edit' })).status, 200);
    assert.equal((await request(sharingPath, owner, 'PUT', { access: 'link', permission: 'edit' })).status, 200);
    const openViaLink = await request('/api/pages/doc', other);
    assert.equal(openViaLink.status, 200);
    assert.equal((await openViaLink.json() as { permission: string }).permission, 'edit');
    assert.equal((await request(historyPath, other)).status, 403);
    assert.equal((await request(`${historyPath}/version/${archiveFilename}`, other)).status, 403);
    assert.equal((await restore(archiveFilename, beforeRestore.contentUpdatedAt, other)).status, 403);
    assert.equal((await request(sharingPath, owner, 'PUT', { access: 'restricted', permission: 'view' })).status, 200);
    assert.equal((await request(peoplePath, owner, 'POST', { email: 'other@example.test', permission: 'view' })).status, 200);
    assert.equal((await restore(archiveFilename, beforeRestore.contentUpdatedAt, other)).status, 403);
    assert.equal((await request(`${peoplePath}/other`, owner, 'PUT', { permission: 'comment' })).status, 200);
    assert.equal((await restore(archiveFilename, beforeRestore.contentUpdatedAt, other)).status, 403);
    assert.equal(await readContent('/api/pages/doc'), latestContent);
    assert.deepEqual(await listHistory(), beforeRestore);

    const response = await restore(archiveFilename, beforeRestore.contentUpdatedAt);
    assert.equal(response.status, 200, await response.clone().text());
    const restored = await response.json() as { restored: boolean; updatedAt: number };
    assert.equal(restored.restored, true);
    assert.ok(restored.updatedAt > beforeRestore.contentUpdatedAt);
    await Promise.all([waitForText(first, archiveText), waitForText(second, archiveText)]);
    assert.equal(readBlocks(second.doc)[0].type, 'heading');
    const postRestoreHistory = await listHistory();
    assert.equal(postRestoreHistory.contentUpdatedAt, restored.updatedAt);
    const undoVersion = postRestoreHistory.versions.find(({ filename }) =>
      !beforeRestore.versions.some((previous) => previous.filename === filename));
    assert.ok(undoVersion);
    assert.equal(await readContent(`${historyPath}/version/${undoVersion.filename}`), latestContent);
    assert.ok((await readContent('/api/pages/doc')).includes(archiveText));
    assert.equal((await restore(archiveFilename, beforeRestore.contentUpdatedAt)).status, 409);

    const undo = await restore(undoVersion.filename, postRestoreHistory.contentUpdatedAt, member);
    assert.equal(undo.status, 200, await undo.clone().text());
    const undone = await undo.json() as { restored: boolean; updatedAt: number };
    assert.equal(undone.restored, true);
    assert.ok(undone.updatedAt > restored.updatedAt);
    await Promise.all([waitForText(first, newText), waitForText(second, newText)]);
    const undoneContent = JSON.parse(await readContent('/api/pages/doc')) as typeof blocks;
    assert.equal(undoneContent[0].id, snapshot.blocks[0].id);
    assert.equal(undoneContent[0].content[0].text, newText);
    const reconnected = new Client(editorUrl, origin, owner);
    clients.push(reconnected);
    await reconnected.synced;
    await waitForText(reconnected, newText);
  } finally {
    for (const client of clients) {
      client.socket.terminate();
      client.doc.destroy();
    }
    await host.rooms.close();
    await new Promise<void>((done) => server.close(() => done()));
    f.clean();
  }
});

test('opening a collaborative document or acknowledging an unchanged state does not reset its edit time', async () => {
  const f = fixture(),
    server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const host = createHost(
    f.db,
    f.bucket,
    { SESSION_SECRET: SECRET, PUBLIC_ORIGIN: origin },
    '/nonexistent',
  );
  server.on('request', getRequestListener(host.fetch));
  host.rooms.attach(server, origin);
  let client: Client | undefined;
  try {
    client = new Client(
      `${origin.replace('http', 'ws')}/api/collaboration/doc`,
      origin,
      await cookie(host.bindings, 'owner'),
    );
    await client.synced;
    client.send(1);
    await client.ack(1);
    assert.equal(client.messages.find((message) => message.type === 'sync')?.updatedAt, 1);
    const editedAt = () =>
      f.db.sqlite.prepare("SELECT updated_at FROM pages_meta WHERE id='doc'").get()!.updated_at;
    assert.equal(editedAt(), 1);
    const snapshot = captureDocument(client.doc);
    applyBlocks(client.doc, snapshot, [
      { ...snapshot.blocks[0], content: [{ type: 'text', text: 'actual edit', styles: {} }] },
    ]);
    client.send(2);
    await client.ack(2);
    assert.ok(Number(editedAt()) > 1);
    assert.equal(
      client.messages.find((message) => message.type === 'ack' && message.sequence === 2)
        ?.updatedAt,
      editedAt(),
    );
    const saved = editedAt();
    client.send(3);
    await client.ack(3);
    assert.equal(editedAt(), saved);
  } finally {
    client?.socket.terminate();
    client?.doc.destroy();
    await host.rooms.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.clean();
  }
});
test('viewers receive live revisions; downgrades and revocation reject forged WebSocket edits', async () => {
  const f = fixture(),
    server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const host = createHost(
    f.db,
    f.bucket,
    { SESSION_SECRET: SECRET, PUBLIC_ORIGIN: origin },
    '/nonexistent',
  );
  server.on('request', getRequestListener(host.fetch));
  host.rooms.attach(server, origin);
  const clients: Client[] = [];
  try {
    const owner = await cookie(host.bindings, 'owner'),
      member = await cookie(host.bindings, 'member');
    const change = async (path: string, body?: unknown, method = 'PUT') => {
      const response = await host.fetch(
        new Request(origin + '/api/pages/doc/sharing' + path, {
          method,
          headers: { cookie: owner, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      assert.equal(response.status, 200);
      return response;
    };
    await change('/people', { email: 'member@example.test', permission: 'view' }, 'POST');
    await change('', { access: 'restricted', permission: 'view' });
    const url = origin.replace('http:', 'ws:') + '/api/collaboration/doc';
    const a = new Client(url, origin, owner),
      b = new Client(url, origin, member);
    clients.push(a, b);
    await Promise.all([a.synced, b.synced]);
    assert.equal(b.messages.find((m) => m.type === 'sync')?.permission, 'view');
    const updated = captureDocument(a.doc).blocks;
    updated[0].content = [{ type: 'text', text: 'Live read-only text', styles: {} }];
    applyBlocks(a.doc, captureDocument(a.doc), updated);
    a.send(1);
    await a.ack(1);
    const waitForText = async () => {
      const until = Date.now() + 3000;
      while ((readBlocks(b.doc)[0].content[0] as { text: string }).text !== 'Live read-only text') {
        if (Date.now() > until) throw new Error('Viewer did not receive revision');
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await waitForText();
    await change('/people/member', { permission: 'edit' });
    b.send(2);
    await b.ack(2);
    await change('/people/member', { permission: 'view' });
    const closed = once(b.socket, 'close');
    b.send(3);
    assert.equal((await closed)[0], 1008);
    assert.equal(
      b.messages.some((m) => m.type === 'ack' && m.sequence === 3),
      false,
    );
    assert.equal(
      (
        JSON.parse(
          f.db.sqlite.prepare("SELECT content FROM page_content WHERE page_id='doc'").get()!
            .content as string,
        )[0].content[0] as { text: string }
      ).text,
      'Live read-only text',
    );
    const reader = new Client(url, origin, member);
    clients.push(reader);
    await reader.synced;
    const revoked = once(reader.socket, 'close');
    await change('/people/member', undefined, 'DELETE');
    assert.equal((await revoked)[0], 1008);
    const denied = new Client(url, origin, member);
    clients.push(denied);
    await assert.rejects(denied.synced);
  } finally {
    for (const client of clients) client.socket.terminate();
    await host.rooms.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.clean();
  }
});
test('anonymous link WebSockets persist edits and reject forged edits after downgrade or revocation', async () => {
  const f = fixture(),
    server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const host = createHost(
    f.db,
    f.bucket,
    { SESSION_SECRET: SECRET, PUBLIC_ORIGIN: origin },
    '/nonexistent',
  );
  server.on('request', getRequestListener(host.fetch));
  host.rooms.attach(server, origin);
  const clients: Client[] = [];
  try {
    const owner = await cookie(host.bindings, 'owner');
    const change = async (access: string, permission: string) => {
      const response = await host.fetch(
        new Request(origin + '/api/pages/doc/sharing', {
          method: 'PUT',
          headers: { cookie: owner, 'Content-Type': 'application/json' },
          body: JSON.stringify({ access, permission }),
        }),
      );
      assert.equal(response.status, 200);
    };
    await change('link', 'edit');
    const link = await host.fetch(new Request(origin + '/api/link-pages/doc'));
    const visitor = link.headers.get('set-cookie')!.split(';')[0];
    const url = origin.replace('http:', 'ws:') + '/api/collaboration/doc';
    const ordinary = new Client(url, origin, visitor);
    clients.push(ordinary);
    await assert.rejects(ordinary.synced);
    const anonymous = new Client(url + '?link=1', origin, visitor);
    clients.push(anonymous);
    await anonymous.synced;
    assert.equal(anonymous.messages.find((m) => m.type === 'sync')?.permission, 'edit');
    const updated = captureDocument(anonymous.doc).blocks;
    updated[0].content = [{ type: 'text', text: 'Persisted anonymous edit', styles: {} }];
    applyBlocks(anonymous.doc, captureDocument(anonymous.doc), updated);
    anonymous.send(1);
    await anonymous.ack(1);
    assert.match(
      f.db.sqlite.prepare("SELECT content FROM page_content WHERE page_id='doc'").get()!
        .content as string,
      /Persisted anonymous edit/,
    );
    await change('link', 'view');
    const closed = once(anonymous.socket, 'close');
    anonymous.send(2);
    assert.equal((await closed)[0], 1008);
    assert.equal(
      anonymous.messages.some((m) => m.type === 'ack' && m.sequence === 2),
      false,
    );
    const reader = new Client(url + '?link=1', origin, visitor);
    clients.push(reader);
    await reader.synced;
    const revoked = once(reader.socket, 'close');
    await change('restricted', 'view');
    assert.equal((await revoked)[0], 1008);
    const denied = new Client(url + '?link=1', origin, visitor);
    clients.push(denied);
    await assert.rejects(denied.synced);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get()?.n, 3);
  } finally {
    for (const client of clients) client.socket.terminate();
    await host.rooms.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.clean();
  }
});
test('blacklisting an active collaborator revokes its sessions and prevents new revisions and reconnects', async () => {
  const f = fixture(),
    server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const host = createHost(
    f.db,
    f.bucket,
    { SESSION_SECRET: SECRET, PUBLIC_ORIGIN: origin, ADMIN_EMAIL: 'owner@example.test' },
    '/nonexistent',
  );
  server.on('request', getRequestListener(host.fetch));
  host.rooms.attach(server, origin);
  const clients: Client[] = [];
  try {
    const owner = await cookie(host.bindings, 'owner'),
      member = await cookie(host.bindings, 'member');
    const url = origin.replace('http:', 'ws:') + '/api/collaboration/doc';
    const a = new Client(url, origin, owner),
      b = new Client(url, origin, member);
    clients.push(a, b);
    await Promise.all([a.synced, b.synced]);
    const closed = once(b.socket, 'close');
    const denied = await host.fetch(
      new Request(`${origin}/api/auth/admin/sso-config`, {
        method: 'PUT',
        headers: { cookie: owner, 'Content-Type': 'application/json' },
        body: JSON.stringify({ blockedEmails: ['member@example.test'] }),
      }),
    );
    assert.equal(denied.status, 200);
    await closed;
    const snapshot = captureDocument(a.doc);
    snapshot.blocks[0].content = [
      { type: 'text', text: 'Only the permitted user receives this revision', styles: {} },
    ];
    applyBlocks(a.doc, captureDocument(a.doc), snapshot.blocks);
    a.send(1);
    await a.ack(1);
    assert.equal(
      b.messages.some((message) => message.type === 'update'),
      false,
    );
    assert.equal(
      (await host.fetch(new Request(`${origin}/api/pages/doc`, { headers: { cookie: member } })))
        .status,
      401,
    );
    const lateSession = await cookie(host.bindings, 'member');
    for (const method of ['PUT', 'POST']) {
      const deniedWrite = await host.fetch(
        new Request(`${origin}/api/pages/doc/content`, {
          method,
          headers: { cookie: lateSession, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: JSON.stringify(blocks) }),
        }),
      );
      assert.equal(deniedWrite.status, 401);
    }
    const reconnect = new Client(url, origin, member);
    clients.push(reconnect);
    await assert.rejects(reconnect.synced);
  } finally {
    for (const client of clients) client.socket.terminate();
    await host.rooms.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.clean();
  }
});
test('authenticated WebSocket peers merge concurrent text, save, reconnect, and reject outsiders', async () => {
  const f = fixture(),
    server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const host = createHost(
    f.db,
    f.bucket,
    { SESSION_SECRET: SECRET, PUBLIC_ORIGIN: origin },
    '/nonexistent',
  );
  server.on('request', getRequestListener(host.fetch));
  host.rooms.attach(server, origin);
  const clients: Client[] = [];
  try {
    const owner = await cookie(host.bindings, 'owner'),
      member = await cookie(host.bindings, 'member'),
      outsider = await cookie(host.bindings, 'other');
    const url = origin.replace('http:', 'ws:') + '/api/collaboration/doc';
    const a = new Client(url, origin, owner),
      b = new Client(url, origin, member);
    clients.push(a, b);
    await Promise.all([a.synced, b.synced]);
    const sa = captureDocument(a.doc),
      sb = captureDocument(b.doc);
    sa.blocks[0].content = [{ type: 'text', text: 'hello A', styles: {} }];
    // Capture anew: mutation snapshots are immutable inputs to the binding.
    applyBlocks(a.doc, captureDocument(a.doc), sa.blocks);
    sb.blocks[0].content = [{ type: 'text', text: 'hello B', styles: {} }];
    applyBlocks(b.doc, captureDocument(b.doc), sb.blocks);
    a.send(1);
    b.send(1);
    await Promise.all([a.ack(1), b.ack(1)]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(readBlocks(a.doc), readBlocks(b.doc));
    const saved = JSON.parse(
      f.db.sqlite.prepare("SELECT content FROM page_content WHERE page_id='doc'").get()!
        .content as string,
    );
    assert.match(saved[0].content[0].text, /A/);
    assert.match(saved[0].content[0].text, /B/);
    const c = new Client(url, origin, owner);
    clients.push(c);
    await c.synced;
    assert.deepEqual(readBlocks(c.doc), saved);
    const contentURL = `${origin}/api/pages/doc/content`;
    const original = await host.fetch(
      new Request(`${origin}/api/pages/doc`, { headers: { cookie: owner } }),
    );
    const etag = original.headers.get('etag')!;
    const replacement = JSON.stringify([
      { ...blocks[0], content: [{ type: 'text', text: 'Rest replacement', styles: {} }] },
    ]);
    const replace = (revision?: string, method = 'PUT') =>
      host.fetch(
        new Request(contentURL, {
          method,
          headers: {
            cookie: owner,
            'Content-Type': 'application/json',
            ...(revision ? { 'If-Match': revision } : {}),
          },
          body: JSON.stringify({ content: replacement }),
        }),
      );
    assert.equal((await replace()).status, 409);
    assert.equal((await replace(undefined, 'POST')).status, 409);
    assert.equal((await replace(etag)).status, 200);
    assert.equal((await replace(etag)).status, 409);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((readBlocks(a.doc)[0].content[0] as { text: string }).text, 'Rest replacement');
    applyBlocks(a.doc, captureDocument(a.doc), []);
    a.send(3);
    await a.ack(3);
    assert.equal(readBlocks(a.doc).length, 1);
    assert.deepEqual(readBlocks(a.doc)[0].content, []);
    const rejected = new Client(url, origin, outsider);
    clients.push(rejected);
    await assert.rejects(rejected.synced);
    f.db.sqlite.prepare("DELETE FROM team_members WHERE user_id='member'").run();
    const closed = once(b.socket, 'close');
    b.send(2);
    await closed;
    assert.equal(
      b.messages.some((m) => m.type === 'ack' && m.sequence === 2),
      false,
    );
  } finally {
    for (const client of clients) client.socket.terminate();
    await host.rooms.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.clean();
  }
});
