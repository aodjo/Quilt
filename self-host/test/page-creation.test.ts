import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import type { DbData } from '../../worker/src/lib/database-types';
import { isEmptyDocumentBlocks, isEmptyDocumentContent } from '../../worker/src/lib/page-creation';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';
import { Y, initializeDocument } from '../../worker/shared/document';

const blank = [{ id: 'blank', type: 'paragraph', props: {}, content: [], children: [] }];
const text = [
  {
    id: 'text',
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text: 'Must survive', styles: {} }],
    children: [],
  },
];
async function fixture(origin = 'http://localhost:8788') {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-creation-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite.exec(
    "INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1,1),('member','member','Member','member@example.test',1,1,1),('other','other','Other','other@example.test',1,1,1)",
  );
  const host = createHost(
    db,
    new FileBucket(join(directory, 'uploads')),
    { SESSION_SECRET: 'creation-tests-secret-at-least-32-characters', PUBLIC_ORIGIN: origin },
    '/nonexistent',
  );
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies: Record<string, string> = {};
  for (const user of ['owner', 'member', 'other'])
    cookies[user] = (
      await auth.request(`http://localhost/${user}`, undefined, host.bindings)
    ).headers
      .get('set-cookie')!
      .split(';')[0];
  const req = (
    path: string,
    method = 'GET',
    body?: unknown,
    user = 'owner',
    headers: Record<string, string> = {},
  ) =>
    host.fetch(
      new Request(origin + path, {
        method,
        headers: {
          cookie: cookies[user] ?? '',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const workspace = (
    (await (await req('/api/workspaces', 'POST', { name: 'Creation' })).json()) as {
      workspace: Workspace;
    }
  ).workspace;
  const create = async (body: Record<string, unknown> = {}) => {
    const response = await req('/api/pages', 'POST', { type: 'doc', ...body }, 'owner', {
      'X-Workspace-Id': workspace.id,
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as Page;
  };
  const content = (id: string) =>
    db.sqlite.prepare('SELECT content,type FROM page_content WHERE page_id=?').get(id)!;
  const convert = (id: string, view = 'table', user = 'owner') =>
    req(`/api/pages/${id}/database`, 'POST', { view }, user);
  return {
    db,
    host,
    cookies,
    req,
    workspace,
    create,
    content,
    convert,
    async close() {
      await host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('direct database creation seeds all layouts without sample rows and validates before inserting', async () => {
  const f = await fixture();
  try {
    for (const layout of ['table', 'board', 'gallery', 'list', 'calendar', 'timeline', 'chart', 'form']) {
      const page = await f.create({
        type: 'database',
        title: 'Named ' + layout,
        databaseView: layout,
      });
      const data = JSON.parse(String(f.content(page.id).content)) as DbData;
      assert.equal(page.title, 'Named ' + layout);
      assert.equal(page.workspaceId, f.workspace.id);
      assert.equal(data.rows.length, 0);
      assert.equal(data.views[0]?.type, layout);
      assert.equal(data.schema.properties.filter((p) => p.type === 'title').length, 1);
      if (layout === 'board') {
        assert.equal(data.views[0]?.groupBy, 'status');
        assert.equal(data.schema.properties.find((p) => p.id === 'status')?.options?.length, 3);
      }
      if (layout === 'calendar' || layout === 'timeline') {
        assert.equal(data.views[0]?.dateProperty, 'date');
        assert.equal(data.schema.properties.find((p) => p.id === 'date')?.type, 'date');
      }
      if (layout === 'form') {
        assert.deepEqual(data.views.map(({ type }) => type), ['form', 'table']);
        assert.deepEqual(data.views[0]?.form?.questions.map(({ propertyId }) => propertyId), ['title', 'question-2']);
        assert.equal(data.schema.properties.find(({ id }) => id === 'respondent')?.type, 'created_by');
      }
    }
    const before = f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta').get()!.n;
    for (const body of [
      { type: 'database', databaseView: 'unsupported' },
      { type: 'doc', databaseView: 'board' },
      { creationId: 'not-uuid' },
      { type: 'database', wrappedKey: 'opaque' },
      { type: 'database', title: 'x'.repeat(1001) },
    ])
      assert.equal((await f.req('/api/pages', 'POST', body)).status, 400);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta').get()!.n, before);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM page_content').get()!.n, before);
  } finally {
    await f.close();
  }
});

test('an inline form creates its response database once and records the respondent without exposing responses in the document publication', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const host = await f.create({ title: 'Survey document' });
    const hostPath = `/api/pages/${host.id}`;
    const initial = JSON.stringify([...text, ...blank]);
    assert.equal((await f.req(`${hostPath}/content`, 'PUT', { content: initial })).status, 200);
    const id = crypto.randomUUID();
    const insert = (mode: string, actor = 'owner', anchorId = 'blank') =>
      f.req(`${hostPath}/database-block`, 'POST', { id, mode, anchorId }, actor, { 'X-Workspace-Id': f.workspace.id });
    assert.equal((await insert('form', 'member')).status, 403);
    assert.equal((await insert('form', 'owner', text[0].id)).status, 409);
    const attempts = await Promise.all([insert('form'), insert('form')]);
    for (const response of attempts) {
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), { sourceId: id, linkId: id, blockId: `linked_${id}` });
    }
    assert.equal((await insert('inline')).status, 409);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta WHERE parent_id=?').get(host.id)!.n, 1);
    const child = await (await f.req(`/api/pages/${id}`)).json() as Page;
    assert.equal(child.parentId, host.id);
    assert.equal(child.type, 'database');
    const body = String(f.content(host.id).content);
    const blocks = JSON.parse(body) as Array<{ id: string; type: string; props: { linkedViewId?: string } }>;
    assert.deepEqual(blocks[0], text[0]);
    assert.equal(blocks[1]?.props.linkedViewId, id);
    assert.equal(blocks[2]?.type, 'paragraph');

    const source = `/api/database/${id}`;
    const form = `${source}/forms/default`;
    const questions = (await (await f.req(form, 'GET', undefined, 'member')).json()) as {
      questions: Array<{ propertyId: string; maxChoices?: number; options?: unknown[] }>;
    };
    assert.deepEqual(questions.questions.map(({ propertyId }) => propertyId), ['title', 'question-2']);
    assert.equal(questions.questions[1]?.maxChoices, 1);
    assert.equal(questions.questions[1]?.options?.length, 3);
    assert.equal((await f.req(source, 'GET', undefined, 'member')).status, 403);
    const submit = (title: string) => f.req(form, 'POST', { submissionId: crypto.randomUUID(),
      answers: { title, 'question-2': ['option-2'] } }, 'member');
    assert.equal((await submit('Private named response')).status, 200);
    assert.equal((await f.req(`${form}/sharing`, 'PUT', { audience: 'workspace', workspaceAnonymous: true })).status, 200);
    assert.equal((await submit('Private anonymous response')).status, 200);
    const saved = await (await f.req(source)).json() as DbData;
    assert.deepEqual(saved.views.map(({ id, type }) => [id, type]), [['default', 'form'], ['responses', 'table']]);
    assert.deepEqual(saved.rows.map(({ createdBy }) => createdBy), ['member', undefined]);
    assert.deepEqual(saved.rows.map(({ id }) => saved.computed?.[id]?.respondent), ['member', null]);
    const linkedPath = `/api/database/linked/${id}`;
    const linked = await (await f.req(linkedPath)).json() as { data: DbData; viewRevision: string };
    assert.deepEqual(linked.data.rows, []);
    assert.equal(linked.data.views[0]?.type, 'form');
    assert.equal((await f.req(linkedPath, 'PATCH', { viewRevision: linked.viewRevision,
      view: { ...linked.data.views[0], type: 'table' } })).status, 400);

    assert.equal((await f.req(`${hostPath}/sharing`, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    const published = await f.req(`/api/hosting/pages/${host.id}/publication`, 'PUT', { title: host.title, content: body });
    assert.equal(published.status, 200, await published.clone().text());
    const { publication: { slug } } = await published.json() as { publication: { slug: string } };
    const snapshot = await (await f.req(`/api/public/${slug}`, 'GET', undefined, 'anonymous')).json() as { content: string };
    assert.ok(snapshot.content.includes('Must survive'));
    assert.ok(!snapshot.content.includes('Private named response'));
    assert.ok(!snapshot.content.includes('linkedSnapshot'));
    assert.ok(!snapshot.content.includes(id));
  } finally { await f.close(); }
});

test('creation UUID retries atomically acknowledge the same request and reject scope or layout collisions', async () => {
  const f = await fixture();
  try {
    const creationId = crypto.randomUUID(),
      body = { creationId, type: 'database', title: 'Retry', databaseView: 'board' };
    const responses = await Promise.all([
      f.req('/api/pages', 'POST', body, 'owner', { 'X-Workspace-Id': f.workspace.id }),
      f.req('/api/pages', 'POST', body, 'owner', { 'X-Workspace-Id': f.workspace.id }),
    ]);
    assert.deepEqual(
      responses.map((r) => r.status),
      [200, 200],
    );
    for (const response of responses)
      assert.equal(((await response.json()) as Page).id, creationId);
    assert.equal(
      f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta WHERE id=?').get(creationId)!.n,
      1,
    );
    for (const patch of [
      { title: 'Different' },
      { databaseView: 'table' },
      { type: 'doc', databaseView: undefined },
    ])
      assert.equal(
        (
          await f.req('/api/pages', 'POST', { ...body, ...patch }, 'owner', {
            'X-Workspace-Id': f.workspace.id,
          })
        ).status,
        409,
      );
    assert.equal((await f.req('/api/pages', 'POST', body, 'other')).status, 409);
    const data = JSON.parse(String(f.content(creationId).content)) as DbData;
    assert.equal(data.rows.length, 0);
    assert.equal(data.views[0]?.type, 'board');
  } finally {
    await f.close();
  }
});

test('empty conversion preserves page context and ACL, supports editors, and is idempotent without resetting rows', async () => {
  const f = await fixture();
  try {
    const parent = await f.create({ title: 'Parent' }),
      page = await f.create({ title: 'Keep title', parentId: parent.id });
    assert.equal(
      (
        await f.req(`/api/pages/${page.id}`, 'PUT', {
          icon: '📘',
          cover: 'https://example.test/cover',
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await f.req(`/api/pages/${page.id}/sharing/people`, 'POST', {
          email: 'member@example.test',
          permission: 'edit',
        })
      ).status,
      200,
    );
    const before = f.db.sqlite.prepare('SELECT * FROM pages_meta WHERE id=?').get(page.id)!;
    f.db.sqlite
      .prepare('UPDATE page_content SET content=? WHERE page_id=?')
      .run(JSON.stringify(blank), page.id);
    assert.equal((await f.convert(page.id, 'calendar', 'other')).status, 403);
    const response = await f.convert(page.id, 'calendar', 'member');
    assert.equal(response.status, 200, await response.clone().text());
    const converted = (await response.json()) as Page;
    for (const key of [
      'id',
      'title',
      'parentId',
      'ownerId',
      'scope',
      'teamId',
      'workspaceId',
    ] as const)
      assert.equal(converted[key], page[key]);
    const after = f.db.sqlite.prepare('SELECT * FROM pages_meta WHERE id=?').get(page.id)!;
    for (const key of [
      'icon',
      'cover',
      'created_at',
      'owner_id',
      'parent_id',
      'workspace_id',
      'scope',
      'team_id',
    ])
      assert.equal(after[key], before[key]);
    assert.equal((await f.req(`/api/pages/${page.id}`, 'GET', undefined, 'member')).status, 200);
    assert.equal(
      (
        await f.req(`/api/database/${page.id}/mutate`, 'POST', {
          type: 'row.add',
          row: {
            id: 'keep',
            cells: { title: 'Keep row' },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        })
      ).status,
      200,
    );
    const stored = f.content(page.id).content;
    assert.equal((await f.convert(page.id, 'board')).status, 200);
    assert.equal(f.content(page.id).content, stored);
    assert.equal(
      (await f.req(`/api/pages/${page.id}/content`, 'PUT', { content: JSON.stringify(text) }))
        .status,
      409,
    );
    assert.equal(f.content(page.id).content, stored);
    assert.equal(
      f.db.sqlite.prepare('SELECT dirty FROM page_search_text WHERE page_id=?').get(page.id)!.dirty,
      1,
    );
    assert.ok(
      Number(
        f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM page_history WHERE page_id=?').get(page.id)!
          .n,
      ) >= 1,
    );
  } finally {
    await f.close();
  }
});

test('conversion refuses malformed, nonempty, encrypted, child-bearing and database-row documents without loss', async () => {
  const f = await fixture();
  try {
    for (const source of [
      '{}',
      '{broken',
      JSON.stringify(text),
      JSON.stringify([{ ...blank[0], id: null }]),
      JSON.stringify([{ ...blank[0], type: 'heading' }]),
      JSON.stringify([{ ...blank[0], children: undefined }]),
      JSON.stringify([{ ...blank[0], props: { latex: 'x' } }]),
    ]) {
      const page = await f.create();
      f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(source, page.id);
      assert.equal((await f.convert(page.id)).status, 409);
      assert.equal(f.content(page.id).content, source);
      assert.equal(f.content(page.id).type, 'doc');
    }
    const encrypted = await f.create({ wrappedKey: 'cipher' });
    assert.equal((await f.convert(encrypted.id)).status, 409);
    const parent = await f.create(),
      child = await f.create({ parentId: parent.id });
    assert.equal((await f.convert(parent.id)).status, 409);
    assert.equal(
      f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(child.id)!.parent_id,
      parent.id,
    );
    assert.equal(f.content(parent.id).type, 'doc');
    const database = await f.create({ type: 'database' });
    assert.equal(
      (await f.req(`/api/pages/${child.id}/reorder`, 'PUT', { parentId: database.id, order: 0 }))
        .status,
      409,
    );
    assert.equal(
      (
        await f.req('/api/pages', 'POST', { parentId: database.id }, 'owner', {
          'X-Workspace-Id': f.workspace.id,
        })
      ).status,
      409,
    );
    await f.req(`/api/database/${database.id}/mutate`, 'POST', {
      type: 'row.add',
      row: {
        id: 'row',
        cells: { title: 'Row' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    const row = (await (await f.req(`/api/database/${database.id}/row/row/page`)).json()) as {
      pageId: string;
    };
    assert.equal((await f.convert(row.pageId)).status, 409);
    assert.equal(f.content(row.pageId).type, 'doc');
    for (const body of [{ view: 'unsupported' }, { view: null }, null, []])
      assert.equal((await f.req(`/api/pages/${child.id}/database`, 'POST', body)).status, 400);
    const legacy = await f.create();
    f.db.sqlite
      .prepare('UPDATE page_content SET content=? WHERE page_id=?')
      .run(JSON.stringify({ format: 'markdown', content: '\n' }), legacy.id);
    assert.equal((await f.convert(legacy.id)).status, 200);
  } finally {
    await f.close();
  }
});

test('published document snapshots retain their frozen document type after source conversion', async () => {
  const f = await fixture();
  try {
    const page = await f.create({ title: 'Snapshot' });
    const published = await f.req(`/api/hosting/pages/${page.id}/publication`, 'PUT', {
      title: 'Snapshot',
      content: JSON.stringify(text),
    });
    assert.equal(published.status, 200);
    const result = (await published.json()) as { publication: { slug: string } };
    const original = f.db.sqlite
      .prepare('SELECT content FROM published_pages WHERE page_id=?')
      .get(page.id)!.content;
    assert.equal((await f.convert(page.id)).status, 200);
    const response = await f.req(`/api/public/${result.publication.slug}`, 'GET', undefined, '');
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as { type: string; content: string };
    assert.equal(snapshot.type, 'doc');
    assert.equal(snapshot.content, original);
    assert.equal(JSON.parse(snapshot.content)[0].content[0].text, 'Must survive');
  } finally {
    await f.close();
  }
});

test('conversion fences active collaboration, retires persisted state and rejects stale room writes', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number },
    origin = `http://127.0.0.1:${address.port}`;
  const f = await fixture(origin);
  server.on(
    'request',
    getRequestListener((request) => f.host.fetch(request)),
  );
  f.host.rooms.attach(server, origin);
  let socket: WebSocket | undefined;
  try {
    const page = await f.create();
    socket = new WebSocket(`${origin.replace('http', 'ws')}/api/collaboration/${page.id}`, {
      headers: { origin, cookie: f.cookies.owner! },
    });
    await new Promise<void>((resolve, reject) => {
      socket!.on('error', reject);
      socket!.on('message', (raw) => {
        if (JSON.parse(raw.toString()).type === 'sync') resolve();
      });
    });
    assert.equal((await f.convert(page.id)).status, 409);
    assert.equal(f.content(page.id).type, 'doc');
    socket.close();
    await once(socket, 'close');
    assert.equal((await f.convert(page.id)).status, 200);
    assert.equal(
      f.db.sqlite.prepare('SELECT 1 FROM collaborative_documents WHERE page_id=?').get(page.id),
      undefined,
    );
    const stored = f.content(page.id).content;
    const candidate = new Y.Doc();
    initializeDocument(candidate, blank as Parameters<typeof initializeDocument>[1]);
    assert.throws(
      () =>
        (f.host.rooms as unknown as { persist(id: string, doc: Y.Doc): void }).persist(
          page.id,
          candidate,
        ),
      /no longer/,
    );
    candidate.destroy();
    assert.equal(
      (await f.req(`/api/pages/${page.id}/content`, 'POST', { content: JSON.stringify(text) }))
        .status,
      409,
    );
    assert.equal(f.content(page.id).content, stored);
    const stale = new WebSocket(`${origin.replace('http', 'ws')}/api/collaboration/${page.id}`, {
      headers: { origin, cookie: f.cookies.owner! },
    });
    await new Promise<void>((resolve) => {
      stale.on('unexpected-response', (_req, response) => {
        assert.equal(response.statusCode, 403);
        response.resume();
        resolve();
      });
      stale.on('error', () => resolve());
    });
    stale.terminate();
  } finally {
    socket?.terminate();
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('blank detection rejects malformed structures and meaningful empty non-paragraph blocks', () => {
  assert.equal(isEmptyDocumentBlocks(blank), true);
  assert.equal(isEmptyDocumentContent(''), true);
  assert.equal(isEmptyDocumentContent('[]'), true);
  assert.equal(isEmptyDocumentContent('{}'), false);
  for (const value of [
    [{ ...blank[0], id: '' }],
    [{ ...blank[0], props: null }],
    [{ ...blank[0], type: 'checkListItem' }],
    [{ ...blank[0], content: [{ type: 'text', text: '', styles: { bold: true } }] }],
    [{ ...blank[0], content: [{ type: 'mention', id: 'hidden' }] }],
  ])
    assert.equal(isEmptyDocumentBlocks(value), false);
});

test('conversion CAS retains a racing document save; stale saves and late child insertion cannot replace a converted database', async () => {
  const f = await fixture();
  const original = f.db.batch.bind(f.db);
  try {
    const gate = () => {
      let resume!: () => void, entered!: () => void;
      const stopped = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        resume = resolve;
      });
      return { stopped, resume, entered, released };
    };
    const first = await f.create();
    const conversionGate = gate();
    let held = false;
    f.db.batch = async (statements) => {
      if (
        !held &&
        String((statements[0] as unknown as { sql: string }).sql).includes(
          "UPDATE page_content SET type='database'",
        )
      ) {
        held = true;
        conversionGate.entered();
        await conversionGate.released;
      }
      return original(statements);
    };
    const conversion = f.convert(first.id);
    await conversionGate.stopped;
    assert.equal(
      (await f.req(`/api/pages/${first.id}/content`, 'PUT', { content: JSON.stringify(text) }))
        .status,
      200,
    );
    conversionGate.resume();
    assert.equal((await conversion).status, 409);
    assert.equal(f.content(first.id).type, 'doc');
    assert.equal(f.content(first.id).content, JSON.stringify(text));
    f.db.batch = original;
    const second = await f.create();
    const saveGate = gate();
    held = false;
    f.db.batch = async (statements) => {
      if (
        !held &&
        String((statements[0] as unknown as { sql: string }).sql).includes(
          "UPDATE page_content SET type='doc'",
        )
      ) {
        held = true;
        saveGate.entered();
        await saveGate.released;
      }
      return original(statements);
    };
    const saving = f.req(`/api/pages/${second.id}/content`, 'PUT', {
      content: JSON.stringify(text),
    });
    await saveGate.stopped;
    assert.equal((await f.convert(second.id)).status, 200);
    const database = f.content(second.id).content;
    saveGate.resume();
    assert.equal((await saving).status, 409);
    assert.equal(f.content(second.id).content, database);
    f.db.batch = original;
    const third = await f.create();
    const childGate = gate();
    held = false;
    f.db.batch = async (statements) => {
      if (
        !held &&
        String((statements[0] as unknown as { sql: string }).sql).includes('AS parent_guard')
      ) {
        held = true;
        childGate.entered();
        await childGate.released;
      }
      return original(statements);
    };
    const creationId = crypto.randomUUID(),
      creating = f.req(
        '/api/pages',
        'POST',
        { type: 'doc', parentId: third.id, creationId },
        'owner',
        { 'X-Workspace-Id': f.workspace.id },
      );
    await childGate.stopped;
    assert.equal((await f.convert(third.id)).status, 200);
    childGate.resume();
    assert.equal((await creating).status, 409);
    assert.equal(
      f.db.sqlite.prepare('SELECT 1 FROM pages_meta WHERE id=?').get(creationId),
      undefined,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT 1 FROM page_content WHERE page_id=?').get(creationId),
      undefined,
    );
  } finally {
    f.db.batch = original;
    await f.close();
  }
});

test('a sidebar move validated before conversion cannot introduce an untracked database child', async () => {
  const f = await fixture(),
    original = f.db.batch.bind(f.db);
  let resume!: () => void, entered!: () => void;
  const stopped = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    released = new Promise<void>((resolve) => {
      resume = resolve;
    });
  try {
    const parent = await f.create(),
      moved = await f.create();
    f.db.batch = async (statements) => {
      const first = statements[0] as unknown as { sql: string } | undefined;
      if (first?.sql.includes('UPDATE pages_meta SET parent_id=?,sort_order=?')) {
        entered();
        await released;
      }
      return original(statements);
    };
    const moving = f.req(`/api/pages/${moved.id}/reorder`, 'PUT', {
      parentId: parent.id,
      order: 0,
    });
    await stopped;
    assert.equal((await f.convert(parent.id)).status, 200);
    resume();
    assert.equal((await moving).status, 409);
    assert.equal(
      f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(moved.id)!.parent_id,
      null,
    );
    assert.equal(f.content(parent.id).type, 'database');
    assert.equal(f.db.sqlite.prepare("SELECT 1 FROM workspace_activity WHERE page_id=? AND kind='pageMoved'").get(moved.id), undefined);
  } finally {
    f.db.batch = original;
    resume?.();
    await f.close();
  }
});
