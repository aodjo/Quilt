import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-database-publication-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite.exec(
    "INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1,1)",
  );
  const host = createHost(
    db,
    new FileBucket(join(directory, 'uploads')),
    { SESSION_SECRET: 'database-publication-test-secret-at-least-32-characters' },
    '/nonexistent',
  );
  const auth = new Hono<AppEnv>();
  auth.get('/', async (c) => {
    await startSession(c, { userId: 'owner', createdAt: Date.now() });
    return c.text('ok');
  });
  const cookie = (await auth.request('http://localhost/', undefined, host.bindings)).headers
    .get('set-cookie')!
    .split(';')[0];
  const req = (path: string, method = 'GET', body?: unknown) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const workspaceResponse = await req('/api/workspaces', 'POST', { name: 'Publication workspace' });
  assert.equal(workspaceResponse.status, 201);
  const workspace = ((await workspaceResponse.json()) as { workspace: Workspace }).workspace;
  const create = async (title: string) => {
    const response = await host.fetch(
      new Request('http://localhost/api/pages', {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json', 'X-Workspace-Id': workspace.id },
        body: JSON.stringify({ title, type: 'database' }),
      }),
    );
    assert.equal(response.status, 200);
    return (await response.json()) as Page;
  };
  const mutate = async (page: Page, mutation: DbMutation) => {
    const response = await req(`/api/database/${page.id}/mutate`, 'POST', mutation);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as DbData;
  };
  const get = async (page: Page) => {
    const response = await req(`/api/database/${page.id}`);
    assert.equal(response.status, 200);
    return (await response.json()) as DbData;
  };
  const publish = async (page: Page) => {
    // The owner response deliberately includes private computed values. The
    // publication endpoint must rebuild its snapshot rather than trusting it.
    const response = await req(`/api/hosting/pages/${page.id}/publication`, 'PUT', {
      title: 'Public projects',
      content: JSON.stringify(await get(page)),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as { publication: { slug: string } }).publication.slug;
  };
  const readPublic = async (slug: string) => {
    const response = await host.fetch(new Request(`http://localhost/api/public/${slug}`));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = (await response.json()) as { type: string; title: string; content: string };
    return { ...body, data: JSON.parse(body.content) as DbData };
  };
  return {
    host,
    req,
    create,
    mutate,
    get,
    publish,
    readPublic,
    async close() {
      await host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('database publication freezes local formulas and exposes relation/rollup values only for publicly readable targets', async () => {
  const f = await fixture();
  try {
    const source = await f.create('Source projects'),
      target = await f.create('Private related database');
    const targetRow = 'private-related-row-unique',
      secretLabel = 'PRIVATE TARGET LABEL DO NOT PUBLISH',
      secretAmount = 987654321.125;
    await f.mutate(target, {
      type: 'property.add',
      property: { id: 'amount', name: 'Amount', type: 'number' },
    });
    await f.mutate(target, {
      type: 'row.add',
      row: {
        id: targetRow,
        cells: { title: secretLabel, amount: secretAmount },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    for (const property of [
      { id: 'cost', name: 'Cost', type: 'number' as const },
      { id: 'double', name: 'Double', type: 'formula' as const, formula: 'prop("Cost") * 2' },
      {
        id: 'related',
        name: 'Related',
        type: 'relation' as const,
        relation: { databaseId: target.id },
      },
      {
        id: 'total',
        name: 'Total',
        type: 'rollup' as const,
        rollup: {
          relationPropertyId: 'related',
          propertyId: 'amount',
          aggregation: 'sum' as const,
        },
      },
      { id: 'derived', name: 'Derived', type: 'formula' as const, formula: 'prop("Total") + 1' },
      {
        id: 'relatedText',
        name: 'Related text',
        type: 'formula' as const,
        formula: 'prop("Related").join(",")',
      },
    ])
      await f.mutate(source, { type: 'property.add', property });
    await f.mutate(source, {
      type: 'row.add',
      row: {
        id: 'local',
        cells: { title: 'Visible local task', cost: 3, related: [targetRow] },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    const owner = await f.get(source);
    assert.equal(owner.computed?.local?.double, 6);
    assert.equal(owner.computed?.local?.total, secretAmount);
    assert.equal(owner.computed?.local?.derived, secretAmount + 1);
    assert.equal(owner.computed?.local?.relatedText, targetRow);
    assert.equal(owner.relationOptions?.related?.[0]?.title, secretLabel);

    const slug = await f.publish(source),
      privateSnapshot = await f.readPublic(slug);
    assert.equal(privateSnapshot.type, 'database');
    assert.equal(privateSnapshot.title, 'Public projects');
    assert.equal(privateSnapshot.data.rows[0]?.cells.title, 'Visible local task');
    assert.equal(privateSnapshot.data.rows[0]?.cells.cost, 3);
    assert.equal(privateSnapshot.data.computed?.local?.double, 6);
    assert.deepEqual(privateSnapshot.data.rows[0]?.cells.related, []);
    assert.equal(privateSnapshot.data.relationOptions?.related, undefined);
    for (const hidden of [targetRow, secretLabel, String(secretAmount), String(secretAmount + 1)])
      assert.equal(privateSnapshot.content.includes(hidden), false, hidden);
    assert.notEqual(privateSnapshot.data.computed?.local?.total, secretAmount);
    assert.notEqual(privateSnapshot.data.computed?.local?.derived, secretAmount + 1);

    await f.mutate(source, { type: 'row.update', id: 'local', cells: { cost: 7 } });
    assert.equal(
      (await f.readPublic(slug)).content,
      privateSnapshot.content,
      'Live source edits must not rewrite an existing publication',
    );
    const publicTarget = await f.req(`/api/pages/${target.id}/sharing`, 'PUT', {
      access: 'link',
      permission: 'view',
    });
    assert.equal(publicTarget.status, 200, await publicTarget.clone().text());
    assert.equal(
      (await f.readPublic(slug)).content,
      privateSnapshot.content,
      'Changing target visibility must not rewrite an existing publication',
    );

    assert.equal(await f.publish(source), slug);
    const publicSnapshot = await f.readPublic(slug);
    assert.equal(publicSnapshot.data.rows[0]?.cells.cost, 7);
    assert.equal(publicSnapshot.data.computed?.local?.double, 14);
    assert.deepEqual(publicSnapshot.data.rows[0]?.cells.related, [targetRow]);
    assert.equal(publicSnapshot.data.computed?.local?.total, secretAmount);
    assert.equal(publicSnapshot.data.computed?.local?.derived, secretAmount + 1);
    assert.equal(publicSnapshot.data.relationOptions?.related?.[0]?.title, secretLabel);

    await f.mutate(source, { type: 'row.update', id: 'local', cells: { cost: 9 } });
    await f.mutate(target, { type: 'row.update', id: targetRow, cells: { amount: 1234 } });
    assert.equal(
      (await f.readPublic(slug)).content,
      publicSnapshot.content,
      'Live source and related edits must not change the frozen snapshot',
    );
    assert.equal(await f.publish(source), slug);
    const refreshed = await f.readPublic(slug);
    assert.equal(refreshed.data.computed?.local?.double, 18);
    assert.equal(refreshed.data.computed?.local?.total, 1234);
    assert.equal(refreshed.data.computed?.local?.derived, 1235);

    assert.equal(
      (await f.req(`/api/hosting/pages/${source.id}/publication`, 'DELETE')).status,
      200,
    );
    assert.equal(
      (await f.host.fetch(new Request(`http://localhost/api/public/${slug}`))).status,
      404,
    );
  } finally {
    await f.close();
  }
});
