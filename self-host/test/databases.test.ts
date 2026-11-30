import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import { normalizeDatabase, applyDatabaseMutation } from '../../worker/src/lib/database';
import { restoreFromTrash, DatabaseRowRestoreConflict } from '../../worker/src/db/trash';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-databases-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite.exec(
    "INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1,1),('member','member','Member','member@example.test',1,1,1),('other','other','Other','other@example.test',1,1,1)",
  );
  const host = createHost(
    db,
    new FileBucket(join(directory, 'uploads')),
    { SESSION_SECRET: 'database-tests-secret-at-least-32-characters' },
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
    user: string,
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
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
    (await (await req('owner', '/api/workspaces', 'POST', { name: 'Databases' })).json()) as {
      workspace: Workspace;
    }
  ).workspace;
  const create = async (title: string, type = 'database', space = workspace.id) =>
    (await (
      await req('owner', '/api/pages', 'POST', { title, type }, { 'X-Workspace-Id': space })
    ).json()) as Page;
  const page = await create('Projects');
  const endpoint = `/api/database/${page.id}`;
  const get = async (user = 'owner') => {
    const response = await req(user, endpoint);
    assert.equal(response.status, 200);
    return (await response.json()) as DbData;
  };
  const mutate = async (action: DbMutation, user = 'owner') => {
    const response = await req(user, endpoint + '/mutate', 'POST', action);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as DbData;
  };
  const addRow = (id: string, title = id, cells: Record<string, string | number> = {}) =>
    mutate({
      type: 'row.add',
      row: {
        id,
        cells: { title, ...cells },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
  return {
    db,
    host,
    cookies,
    req,
    workspace,
    create,
    page,
    endpoint,
    get,
    mutate,
    addRow,
    async close() {
      await host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('legacy database normalization preserves option labels and stable IDs; malformed writes and document type confusion are rejected', async () => {
  const f = await fixture();
  try {
    const legacy = {
      title: 'Old body title',
      schema: {
        properties: [
          { id: 'title', name: 'Name', type: 'title' },
          { id: 'state', name: 'State', type: 'select', options: ['Todo', 'Done'] },
        ],
      },
      rows: [
        {
          id: 'legacy',
          cells: { title: 'Existing', state: 'Done' },
          createdAt: '2025-01-01T00:00:00.000Z',
        },
      ],
    };
    const original = JSON.stringify(legacy);
    f.db.sqlite
      .prepare('UPDATE page_content SET content=? WHERE page_id=?')
      .run(original, f.page.id);
    const data = await f.get();
    assert.equal(data.title, 'Projects');
    assert.equal(data.views[0]?.type, 'table');
    const done = data.schema.properties
      .find((property) => property.id === 'state')!
      .options!.find((option) => option.name === 'Done')!;
    assert.equal(data.rows[0]?.cells.state, done.id);
    assert.equal(normalizeDatabase(legacy).schema.properties[1]?.options?.[1]?.id, done.id);
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)!
        .content,
      original,
    );
    for (const invalid of [
      {},
      [],
      { schema: { properties: [] }, rows: [] },
      { ...legacy, rows: [{ id: 'bad', cells: { unknown: 'bad' } }] },
    ]) {
      assert.equal((await f.req('owner', f.endpoint, 'PUT', invalid)).status, 400);
      assert.equal(
        f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)!
          .content,
        original,
      );
    }
    const malformed = await f.host.fetch(
      new Request(`http://localhost${f.endpoint}`, {
        method: 'PUT',
        headers: { cookie: f.cookies.owner!, 'Content-Type': 'application/json' },
        body: '{broken',
      }),
    );
    assert.equal(malformed.status, 400);
    const doc = await f.create('Ordinary', 'doc');
    assert.equal((await f.req('owner', `/api/database/${doc.id}`, 'PUT', data)).status, 404);
    f.db.sqlite
      .prepare('UPDATE pages_meta SET wrapped_key=? WHERE id=?')
      .run('encrypted', f.page.id);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', data)).status, 409);
  } finally {
    await f.close();
  }
});

test('granular mutations merge concurrent rows/cells, reject stale replacement and preserve view/schema invariants', async () => {
  const f = await fixture();
  try {
    await f.mutate({
      type: 'property.add',
      property: { id: 'cost', name: 'Cost', type: 'number' },
    });
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await Promise.all([f.addRow('a'), f.addRow('b')]);
    await Promise.all([
      f.mutate({ type: 'row.update', id: 'a', cells: { cost: 12 } }),
      f.mutate({ type: 'row.update', id: 'a', cells: { note: 'parallel' } }),
    ]);
    const data = await f.get();
    const a = data.rows.find((row) => row.id === 'a')!;
    assert.equal(a.cells.cost, 12);
    assert.equal(a.cells.note, 'parallel');
    assert.equal(data.rows.length, 2);
    await f.mutate({ type: 'row.update', id: 'b', cells: { note: 'newer' } });
    assert.equal((await f.req('owner', f.endpoint, 'PUT', data)).status, 409);
    assert.equal((await f.get()).rows.find((row) => row.id === 'b')!.cells.note, 'newer');
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'property.delete',
          id: 'title',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'row.update',
          id: 'a',
          cells: { cost: 'NaN' },
        })
      ).status,
      400,
    );
    const board = {
      id: 'board',
      name: 'Board',
      type: 'board' as const,
      filters: [{ id: 'positive', propertyId: 'cost', operator: 'gt' as const, value: 0 }],
      filterMode: 'and' as const,
      sorts: [{ propertyId: 'cost', direction: 'desc' as const }],
      hiddenProperties: ['note'],
      propertyOrder: ['title', 'cost', 'note'],
      widths: { title: 300 },
      groupBy: 'note',
    };
    await f.mutate({ type: 'view.add', view: board });
    assert.deepEqual(
      (await f.get()).views.find((view) => view.id === 'board'),
      board,
    );
    const before = (await f.get()).revision;
    await f.addRow('retry', 'retry');
    const once = (await f.get()).revision;
    await f.addRow('retry', 'retry');
    assert.equal((await f.get()).revision, once);
    assert.equal(once, before + 1);
    assert.ok(
      Number(
        f.db.sqlite
          .prepare('SELECT COUNT(*) AS n FROM page_history WHERE page_id=?')
          .get(f.page.id)!.n,
      ) > 0,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT dirty FROM page_search_text WHERE page_id=?').get(f.page.id)!
        .dirty,
      1,
    );
  } finally {
    await f.close();
  }
});

test('formulas and relation rollups use only accessible databases in the same workspace', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Private related');
    const targetEndpoint = `/api/database/${target.id}/mutate`;
    const remoteMutation = async (action: DbMutation) => {
      const response = await f.req('owner', targetEndpoint, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    await remoteMutation({
      type: 'property.add',
      property: { id: 'amount', name: 'Amount', type: 'number' },
    });
    await remoteMutation({
      type: 'row.add',
      row: {
        id: 'remote',
        cells: { title: 'Secret target label', amount: 21 },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    await f.mutate({
      type: 'property.add',
      property: { id: 'cost', name: 'Cost', type: 'number' },
    });
    await f.mutate({
      type: 'property.add',
      property: { id: 'double', name: 'Double', type: 'formula', formula: 'prop("Cost") * 2' },
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'related',
        name: 'Related',
        type: 'relation',
        relation: { databaseId: target.id },
      },
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'total',
        name: 'Total',
        type: 'rollup',
        rollup: { relationPropertyId: 'related', propertyId: 'amount', aggregation: 'sum' },
      },
    });
    await f.addRow('local', 'Local', { cost: 3 });
    const result = await f.mutate({
      type: 'row.update',
      id: 'local',
      cells: { related: ['remote'] },
    });
    assert.equal(result.computed?.local?.double, 6);
    assert.equal(result.computed?.local?.total, 21);
    assert.equal(result.relationOptions?.related?.[0]?.title, 'Secret target label');
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'row.update',
          id: 'local',
          cells: { related: ['missing'] },
        })
      ).status,
      400,
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    const member = await f.get('member');
    assert.equal(member.relationOptions?.related, undefined);
    assert.equal(JSON.stringify(member).includes('Secret target label'), false);
    assert.equal(JSON.stringify(member).includes('"total":21'), false);
    const spaceB = (
      (await (await f.req('owner', '/api/workspaces', 'POST', { name: 'Other space' })).json()) as {
        workspace: Workspace;
      }
    ).workspace;
    const other = await f.create('Cross workspace', 'database', spaceB.id);
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'property.add',
          property: {
            id: 'forbidden',
            name: 'Forbidden',
            type: 'relation',
            relation: { databaseId: other.id },
          },
        })
      ).status,
      403,
    );
  } finally {
    await f.close();
  }
});

test('nested relation rollups resolve an ACL-scoped graph and revoke transitive values immediately', async () => {
  const f = await fixture();
  try {
    const middle = await f.create('Middle'),
      leaf = await f.create('Private leaf');
    const mutate = async (page: Page, action: DbMutation) => {
      const response = await f.req('owner', `/api/database/${page.id}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const row = (id: string, cells: Record<string, string | number | string[]>) => ({
      id,
      cells,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await mutate(leaf, {
      type: 'property.add',
      property: { id: 'amount', name: 'Amount', type: 'number' },
    });
    await mutate(leaf, {
      type: 'row.add',
      row: row('leaf_row', { title: 'TRANSITIVE PRIVATE LABEL', amount: 9876543.123 }),
    });
    await mutate(middle, {
      type: 'property.add',
      property: {
        id: 'leaf_link',
        name: 'Leaf',
        type: 'relation',
        relation: { databaseId: leaf.id },
      },
    });
    await mutate(middle, {
      type: 'property.add',
      property: {
        id: 'leaf_sum',
        name: 'Leaf sum',
        type: 'rollup',
        rollup: { relationPropertyId: 'leaf_link', propertyId: 'amount', aggregation: 'sum' },
      },
    });
    await mutate(middle, {
      type: 'row.add',
      row: row('middle_row', { title: 'Middle visible', leaf_link: ['leaf_row'] }),
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'middle_link',
        name: 'Middle',
        type: 'relation',
        relation: { databaseId: middle.id },
      },
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'nested_sum',
        name: 'Nested sum',
        type: 'rollup',
        rollup: { relationPropertyId: 'middle_link', propertyId: 'leaf_sum', aggregation: 'sum' },
      },
    });
    await f.addRow('graph_source', 'Source');
    await f.mutate({
      type: 'row.update',
      id: 'graph_source',
      cells: { middle_link: ['middle_row'] },
    });
    assert.equal((await f.get()).computed?.graph_source?.nested_sum, 9876543.123);
    for (const page of [f.page, middle])
      assert.equal(
        (
          await f.req('owner', `/api/pages/${page.id}/sharing/people`, 'POST', {
            email: 'member@example.test',
            permission: 'view',
          })
        ).status,
        200,
      );
    const hidden = await f.get('member');
    assert.equal(hidden.computed?.graph_source?.nested_sum, null);
    assert.ok(hidden.errors?.graph_source?.nested_sum);
    assert.equal(JSON.stringify(hidden).includes('9876543.123'), false);
    assert.equal(JSON.stringify(hidden).includes('TRANSITIVE PRIVATE LABEL'), false);
    assert.equal(
      (
        await f.req('owner', `/api/pages/${leaf.id}/sharing/people`, 'POST', {
          email: 'member@example.test',
          permission: 'view',
        })
      ).status,
      200,
    );
    assert.equal((await f.get('member')).computed?.graph_source?.nested_sum, 9876543.123);
    await f.req('owner', `/api/pages/${leaf.id}/sharing/people/member`, 'DELETE');
    assert.equal((await f.get('member')).computed?.graph_source?.nested_sum, null);
    // A harmless back edge must neither duplicate the root nor loop forever.
    await mutate(leaf, {
      type: 'property.add',
      property: { id: 'back', name: 'Back', type: 'relation', relation: { databaseId: f.page.id } },
    });
    assert.equal((await f.get()).computed?.graph_source?.nested_sum, 9876543.123);
  } finally {
    await f.close();
  }
});

test('lost-response retries acknowledge identical adds and absent deletes without accepting conflicting definitions', async () => {
  const f = await fixture();
  try {
    const property = { id: 'retry_property', name: 'Retry property', type: 'text' as const };
    const added = await f.mutate({ type: 'property.add', property });
    const retried = await f.mutate({ type: 'property.add', property });
    assert.equal(retried.revision, added.revision);
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'property.add',
          property: { ...property, name: 'Conflicting' },
        })
      ).status,
      400,
    );
    const view = {
      id: 'retry_view',
      name: 'Retry view',
      type: 'table' as const,
      filters: [],
      filterMode: 'and' as const,
      sorts: [],
      hiddenProperties: [],
      propertyOrder: ['title', 'retry_property'],
      widths: {},
    };
    const viewAdded = await f.mutate({ type: 'view.add', view });
    assert.equal((await f.mutate({ type: 'view.add', view })).revision, viewAdded.revision);
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'view.add',
          view: { ...view, name: 'Conflicting' },
        })
      ).status,
      400,
    );
    const viewRemoved = await f.mutate({ type: 'view.delete', id: view.id });
    assert.equal(
      (await f.mutate({ type: 'view.delete', id: view.id })).revision,
      viewRemoved.revision,
    );
    const propertyRemoved = await f.mutate({ type: 'property.delete', id: property.id });
    assert.equal(
      (await f.mutate({ type: 'property.delete', id: property.id })).revision,
      propertyRemoved.revision,
    );
    await f.addRow('retry_delete', 'Delete once');
    const rowRemoved = await f.mutate({ type: 'row.delete', id: 'retry_delete' });
    const trashCount = f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM trash_meta').get()!.n;
    assert.equal(
      (await f.mutate({ type: 'row.delete', id: 'retry_delete' })).revision,
      rowRemoved.revision,
    );
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM trash_meta').get()!.n, trashCount);
  } finally {
    await f.close();
  }
});

test('granular option additions merge concurrent edits and retain option identities across retries and name collisions', async () => {
  const f = await fixture();
  try {
    for (const type of ['select', 'status', 'multi_select'] as const)
      await f.mutate({
        type: 'property.add',
        property: { id: type, name: type, type, options: [] },
      });
    await f.addRow('selected', 'Selected');
    const first = { id: 'first', name: 'First', color: 'blue' as const },
      second = { id: 'second', name: 'Second', color: 'green' as const };
    const before = (await f.get()).revision;
    await Promise.all(
      [first, second].map((option) =>
        f.mutate({ type: 'property.option.add', id: 'select', option }),
      ),
    );
    const merged = await f.get();
    assert.equal(merged.revision, before + 2);
    assert.deepEqual(
      merged.schema.properties
        .find((prop) => prop.id === 'select')!
        .options!.map((option) => option.id)
        .sort(),
      ['first', 'second'],
    );
    await f.mutate({ type: 'row.update', id: 'selected', cells: { select: first.id } });
    const selected = await f.get(),
      history = f.db.sqlite
        .prepare('SELECT COUNT(*) AS n FROM page_history WHERE page_id=?')
        .get(f.page.id)!.n;
    assert.equal(
      (await f.mutate({ type: 'property.option.add', id: 'select', option: first })).revision,
      selected.revision,
    );
    const collision = await f.mutate({
      type: 'property.option.add',
      id: 'select',
      option: { ...first, id: 'other_first', color: 'red' },
    });
    assert.equal(collision.revision, selected.revision);
    assert.deepEqual(
      collision.schema.properties
        .find((prop) => prop.id === 'select')!
        .options!.find((option) => option.name === first.name),
      first,
    );
    assert.equal(collision.rows.find((row) => row.id === 'selected')!.cells.select, first.id);
    assert.equal(
      f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM page_history WHERE page_id=?').get(f.page.id)!
        .n,
      history,
    );
    for (const type of ['status', 'multi_select'] as const) {
      const replies = await Promise.all(
        ['a', 'b'].map((id) =>
          f.mutate({
            type: 'property.option.add',
            id: type,
            option: { id, name: 'Same name', color: 'gray' },
          }),
        ),
      );
      const options = (await f.get()).schema.properties.find((prop) => prop.id === type)!.options!;
      assert.equal(options.length, 1);
      assert.ok(
        replies.every(
          (data) =>
            data.schema.properties.find((prop) => prop.id === type)!.options![0]!.id ===
            options[0]!.id,
        ),
      );
      const value = type === 'multi_select' ? [options[0]!.id] : options[0]!.id;
      assert.equal(
        (await f.mutate({ type: 'row.update', id: 'selected', cells: { [type]: value } })).rows
          .find((row) => row.id === 'selected')!
          .cells[type]?.toString(),
        value.toString(),
      );
    }
  } finally {
    await f.close();
  }
});

test('option mutation enforces editor access, strict definitions and the option limit without partial writes', async () => {
  const f = await fixture();
  try {
    await f.mutate({
      type: 'property.add',
      property: { id: 'tags', name: 'Tags', type: 'select', options: [] },
    });
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    const option = { id: 'valid', name: 'Valid', color: 'blue' as const },
      action = { type: 'property.option.add' as const, id: 'tags', option };
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'view',
    });
    for (const user of ['member', 'other'])
      assert.equal((await f.req(user, f.endpoint + '/mutate', 'POST', action)).status, 403);
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    await f.mutate(action, 'member');
    const stored = f.db.sqlite
      .prepare('SELECT content FROM page_content WHERE page_id=?')
      .get(f.page.id)!.content;
    for (const invalid of [
      { ...action, id: 'missing' },
      { ...action, id: 'title' },
      { ...action, id: 'note' },
      { ...action, option: null },
      { ...action, option: 'legacy' },
      { ...action, option: { ...option, id: '__proto__' } },
      { ...action, option: { ...option, name: ' ' } },
      { ...action, option: { ...option, name: 'x'.repeat(201) } },
      { ...action, option: { ...option, color: 'invalid' } },
      { ...action, option: { ...option, color: null } },
      { ...action, option: { id: 'new', name: 'Missing color' } },
      { ...action, option: { ...option, name: 'Conflicting ID' } },
      { ...action, option: { ...option, color: 'red' } },
    ]) {
      assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);
      assert.equal(
        f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)!
          .content,
        stored,
      );
    }
    const options = Array.from({ length: 200 }, (_, index) => ({
      id: `option_${index}`,
      name: `Option ${index}`,
      color: 'gray' as const,
    }));
    await f.mutate({ type: 'property.update', id: 'tags', patch: { options } });
    const full = await f.get();
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          ...action,
          option: { ...option, id: 'overflow' },
        })
      ).status,
      400,
    );
    assert.equal((await f.get()).revision, full.revision);
    assert.equal((await f.mutate({ ...action, option: options[0]! })).revision, full.revision);
    assert.equal(
      (await f.mutate({ ...action, option: { ...options[0]!, id: 'duplicate_name' } })).revision,
      full.revision,
    );
    // Downgrades take effect on the same granular endpoint before it writes.
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'comment',
    });
    assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', action)).status, 403);
  } finally {
    await f.close();
  }
});

test('granular column resizing merges concurrent columns, retries idempotently and rejects invalid targets or widths', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    const initial = await f.get(),
      viewId = initial.defaultViewId;
    await Promise.all([
      f.mutate({ type: 'view.column.resize', id: viewId, propertyId: 'title', width: 320 }),
      f.mutate({ type: 'view.column.resize', id: viewId, propertyId: 'note', width: 245.5 }),
    ]);
    const resized = await f.get();
    assert.equal(resized.revision, initial.revision + 2);
    assert.deepEqual(resized.views.find((view) => view.id === viewId)!.widths, {
      title: 320,
      note: 245.5,
    });
    const action = {
      type: 'view.column.resize' as const,
      id: viewId,
      propertyId: 'title',
      width: 320,
    };
    assert.equal((await f.mutate(action)).revision, resized.revision);
    for (const invalid of [
      { ...action, id: 'missing' },
      { ...action, propertyId: 'missing' },
      { ...action, propertyId: '__proto__' },
      ...[null, '320', 59, 1601].map((width) => ({ ...action, width })),
    ])
      assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);
    for (const width of [NaN, Infinity, -Infinity])
      assert.throws(() => applyDatabaseMutation(resized, { ...action, width }));
    assert.equal((await f.get()).revision, resized.revision);
    await f.mutate({ ...action, width: 60 });
    assert.equal(
      (await f.mutate({ ...action, width: 1600 })).views.find((view) => view.id === viewId)!.widths
        .title,
      1600,
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'view',
    });
    assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', action)).status, 403);
  } finally {
    await f.close();
  }
});

test('row pages materialize once, inherit database permissions, retain renamed titles and move their content safely to trash', async () => {
  const f = await fixture();
  try {
    await f.addRow('task', 'Task');
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    const edited = f.db.sqlite
      .prepare('SELECT updated_at FROM pages_meta WHERE id=?')
      .get(f.page.id)!.updated_at;
    const open = async (user = 'member') => {
      const response = await f.req(user, f.endpoint + '/row/task/page');
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { pageId: string };
    };
    const [one, two] = await Promise.all([open(), open()]);
    assert.equal(one.pageId, two.pageId);
    assert.equal(
      f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta WHERE parent_id=?').get(f.page.id)!
        .n,
      1,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT owner_id FROM pages_meta WHERE id=?').get(one.pageId)!.owner_id,
      'owner',
    );
    assert.equal(
      f.db.sqlite
        .prepare('SELECT general_access FROM page_access_settings WHERE page_id=?')
        .get(one.pageId)!.general_access,
      'restricted',
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT updated_at FROM pages_meta WHERE id=?').get(f.page.id)!
        .updated_at,
      edited,
    );
    const content = JSON.stringify([
      {
        id: 'row-body',
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: 'Body survives row deletion', styles: {} }],
        children: [],
      },
    ]);
    assert.equal(
      (await f.req('member', `/api/pages/${one.pageId}/content`, 'PUT', { content })).status,
      200,
    );
    assert.equal(
      (await f.req('member', `/api/pages/${one.pageId}`, 'PUT', { title: 'Renamed detail' }))
        .status,
      200,
    );
    assert.equal((await f.get()).rows[0]?.cells.title, 'Renamed detail');
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await f.mutate({ type: 'row.update', id: 'task', cells: { note: 'unrelated' } });
    assert.equal(
      f.db.sqlite.prepare('SELECT title FROM pages_meta WHERE id=?').get(one.pageId)!.title,
      'Renamed detail',
    );
    await f.mutate({ type: 'row.update', id: 'task', cells: { title: 'Cell rename' } });
    assert.equal(
      f.db.sqlite.prepare('SELECT title FROM pages_meta WHERE id=?').get(one.pageId)!.title,
      'Cell rename',
    );
    const duplicate = await f.mutate({ type: 'row.duplicate', id: 'task', newId: 'task_copy' });
    const copied = duplicate.rows.find((row) => row.id === 'task_copy')!;
    assert.ok(copied.pageId && copied.pageId !== one.pageId);
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(copied.pageId)!
        .content,
      content,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT owner_id FROM pages_meta WHERE id=?').get(copied.pageId)!
        .owner_id,
      'owner',
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people/member`, 'DELETE');
    assert.equal((await f.req('member', `/api/pages/${one.pageId}`)).status, 403);
    await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link',
      permission: 'view',
    });
    assert.equal((await f.req('', `/api/link-pages/${one.pageId}`)).status, 200);
    const visit = await f.req('', `/api/link-pages/${f.page.id}`);
    const visitorCookie = visit.headers.get('set-cookie')!.split(';')[0]!;
    const visitorHeaders = { cookie: visitorCookie, 'X-Link-Page-Id': f.page.id };
    assert.equal(
      (await f.req('', f.endpoint + '/row/task/page', 'GET', undefined, visitorHeaders)).status,
      200,
    );
    assert.equal(
      (
        await f.req(
          '',
          f.endpoint + '/mutate',
          'POST',
          { type: 'row.update', id: 'task', cells: { note: 'forbidden' } },
          visitorHeaders,
        )
      ).status,
      403,
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link',
      permission: 'edit',
    });
    assert.equal(
      (
        await f.req(
          '',
          f.endpoint + '/mutate',
          'POST',
          { type: 'row.update', id: 'task', cells: { note: 'anonymous edit' } },
          visitorHeaders,
        )
      ).status,
      200,
    );
    assert.equal(
      (await f.req('', '/api/workspaces', 'GET', undefined, visitorHeaders)).status,
      401,
    );
    await f.mutate({ type: 'row.delete', id: 'task' });
    assert.equal(
      f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE id=?').get(one.pageId),
      undefined,
    );
    const snapshot = f.db.sqlite
      .prepare('SELECT trash_id,page_meta_json FROM trash_meta WHERE page_id=?')
      .get(one.pageId)!;
    const deletedRow = JSON.parse(String(snapshot.page_meta_json));
    assert.equal(deletedRow._databaseId, f.page.id);
    assert.equal(deletedRow._databaseRow.cells.note, 'anonymous edit');
    const deletionHistory = f.db.sqlite
      .prepare(
        'SELECT content FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 1',
      )
      .get(f.page.id)!;
    assert.ok(
      JSON.parse(String(deletionHistory.content)).rows.some(
        (row: { id: string }) => row.id === 'task',
      ),
    );
    assert.equal(
      f.db.sqlite
        .prepare('SELECT content FROM trash_content WHERE trash_id=?')
        .get(snapshot.trash_id)!.content,
      content,
    );
    assert.equal(
      (await f.req('owner', `/api/trash/${snapshot.trash_id}/restore`, 'POST')).status,
      200,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(one.pageId)!
        .content,
      content,
    );
    assert.equal(
      (await f.get()).rows.find((row) => row.id === 'task')?.cells.note,
      'anonymous edit',
    );
    assert.equal((await f.get()).rows.find((row) => row.id === 'task')?.pageId, one.pageId);
    await f.addRow('unopened', 'Never opened', { note: 'cells survive without opening' });
    await f.mutate({ type: 'row.delete', id: 'unopened' });
    const unopened = f.db.sqlite
      .prepare(
        "SELECT trash_id,page_id FROM trash_meta WHERE json_extract(page_meta_json,'$._databaseRow.id')='unopened'",
      )
      .get()!;
    assert.ok(unopened);
    assert.equal(
      (await f.req('owner', `/api/trash/${unopened.trash_id}/restore`, 'POST')).status,
      200,
    );
    assert.equal(
      (await f.get()).rows.find((row) => row.id === 'unopened')?.cells.note,
      'cells survive without opening',
    );
    await f.mutate({ type: 'row.delete', id: 'unopened' });
    const conflicting = f.db.sqlite
      .prepare(
        "SELECT trash_id FROM trash_meta WHERE json_extract(page_meta_json,'$._databaseRow.id')='unopened'",
      )
      .get()!;
    await f.mutate({ type: 'property.delete', id: 'note' });
    await assert.rejects(
      restoreFromTrash(f.db.binding(), String(conflicting.trash_id)),
      DatabaseRowRestoreConflict,
    );
    assert.ok(
      f.db.sqlite.prepare('SELECT 1 FROM trash_meta WHERE trash_id=?').get(conflicting.trash_id),
    );
  } finally {
    await f.close();
  }
});

test('generic row page deletion removes the database row atomically and rejects orphaning moves', async () => {
  const f = await fixture();
  try {
    await f.addRow('generic', 'Generic row');
    const opened = (await (await f.req('owner', f.endpoint + '/row/generic/page')).json()) as {
      pageId: string;
    };
    const body = JSON.stringify([
      {
        id: 'generic_body',
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: 'Generic trash retains body', styles: {} }],
        children: [],
      },
    ]);
    assert.equal(
      (await f.req('owner', `/api/pages/${opened.pageId}/content`, 'PUT', { content: body }))
        .status,
      200,
    );
    const ordinary = await f.create('Ordinary doc', 'doc');
    assert.equal(
      (
        await f.req('owner', `/api/pages/${opened.pageId}/reorder`, 'PUT', {
          parentId: ordinary.id,
          order: 0,
        })
      ).status,
      409,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(opened.pageId)!
        .parent_id,
      f.page.id,
    );
    await f.req('owner', `/api/pages/${opened.pageId}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    assert.equal((await f.req('member', `/api/pages/${opened.pageId}`)).status, 200);
    assert.equal((await f.req('member', `/api/pages/${opened.pageId}`, 'DELETE')).status, 403);
    assert.equal((await f.req('owner', `/api/pages/${opened.pageId}`, 'DELETE')).status, 200);
    assert.equal(
      (await f.get()).rows.some((row) => row.id === 'generic'),
      false,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE id=?').get(opened.pageId),
      undefined,
    );
    const item = f.db.sqlite
      .prepare('SELECT trash_id FROM trash_meta WHERE page_id=?')
      .get(opened.pageId)!;
    assert.equal((await f.req('owner', `/api/trash/${item.trash_id}/restore`, 'POST')).status, 200);
    assert.equal((await f.get()).rows.find((row) => row.id === 'generic')?.pageId, opened.pageId);
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(opened.pageId)!
        .content,
      body,
    );
    assert.equal((await f.req('owner', `/api/pages/${ordinary.id}`, 'DELETE')).status, 200);
  } finally {
    await f.close();
  }
});

test('concurrent trash restores merge row snapshots without losing either row', async () => {
  const f = await fixture();
  try {
    await f.addRow('restore_a', 'A');
    await f.addRow('restore_b', 'B');
    await f.mutate({ type: 'row.delete', id: 'restore_a' });
    await f.mutate({ type: 'row.delete', id: 'restore_b' });
    const items = f.db.sqlite
      .prepare(
        "SELECT trash_id FROM trash_meta WHERE json_extract(page_meta_json,'$._databaseRow.id') IN('restore_a','restore_b')",
      )
      .all();
    assert.equal(items.length, 2);
    const results = await Promise.all(
      items.map((item) => f.req('owner', `/api/trash/${item.trash_id}/restore`, 'POST')),
    );
    assert.deepEqual(
      results.map((result) => result.status),
      [200, 200],
    );
    assert.deepEqual((await f.get()).rows.map((row) => row.id).sort(), ['restore_a', 'restore_b']);
  } finally {
    await f.close();
  }
});

test('pure replay rejects computed-cell writes and retains legacy option identity across renames', () => {
  const data = normalizeDatabase({
    title: 'Legacy',
    schema: {
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'state', name: 'State', type: 'select', options: ['Todo'] },
      ],
    },
    rows: [{ id: 'a', cells: { title: 'A', state: 'Todo' } }],
  });
  const emojis = normalizeDatabase({
    title: 'Emoji',
    schema: {
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'emoji', name: 'Emoji', type: 'select', options: ['😀', '😁'] },
      ],
    },
    rows: [],
  });
  assert.notEqual(
    emojis.schema.properties[1]!.options![0]!.id,
    emojis.schema.properties[1]!.options![1]!.id,
  );
  const option = data.schema.properties[1]!.options![0]!;
  const updated = applyDatabaseMutation(data, {
    type: 'property.update',
    id: 'state',
    patch: { options: [{ ...option, name: 'In progress' }] },
  });
  assert.equal(updated.rows[0]?.cells.state, option.id);
  const formula = applyDatabaseMutation(updated, {
    type: 'property.add',
    property: { id: 'calculated', name: 'Calculated', type: 'formula', formula: '1+2' },
  });
  assert.throws(() =>
    applyDatabaseMutation(formula, { type: 'row.update', id: 'a', cells: { calculated: 3 } }),
  );
});
