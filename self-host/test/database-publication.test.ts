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
  const req = (path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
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

test('publishing a form-only database neither publishes the form nor exposes its responses', async () => {
  const f = await fixture();
  try {
    const page = await f.create('Intake');
    const [table] = (await f.get(page)).views;
    await f.mutate(page, { type: 'view.add', view: { ...table, id: 'intake', type: 'form',
      form: { title: 'Internal questionnaire', questions: [{ propertyId: 'title' }], workspaceResponses: true } } });
    const submitted = await f.req(`/api/database/${page.id}/forms/intake`, 'POST', {
      submissionId: crypto.randomUUID(), answers: { title: 'Private response' },
    });
    assert.equal(submitted.status, 200);
    const slug = await f.publish(page);
    assert.deepEqual((await f.readPublic(slug)).data.views.map(({ id }) => id), [table.id]);
    await f.mutate(page, { type: 'view.delete', id: table.id });
    await f.publish(page);
    const snapshot = await f.readPublic(slug);
    assert.deepEqual(snapshot.data.rows, []);
    assert.ok(!snapshot.content.includes('Private response') && !snapshot.content.includes('Internal questionnaire'));
    assert.equal((await f.get(page)).rows[0]?.cells.title, 'Private response');
  } finally { await f.close(); }
});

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
    await f.mutate(target, { type: 'property.add', property: { id: 'person_preview', name: 'Person', type: 'person' } });
    await f.mutate(target, { type: 'property.add', property: { id: 'hidden_order_only', name: 'Hidden order', type: 'text' } });
    await f.mutate(target, {
      type: 'row.add',
      row: {
        id: targetRow,
        cells: { title: secretLabel, amount: secretAmount, person_preview: ['owner'] },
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
        relation: { databaseId: target.id, displayPropertyIds: ['amount', 'person_preview'],
          displayPropertyOrder: ['amount', 'person_preview', 'title', 'hidden_order_only'] },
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
    assert.deepEqual(owner.relationOptions?.related?.[0]?.displayValues?.map(({ value }) => value), [secretAmount, ['owner']]);
    assert.equal(owner.relationOptions?.related?.[0]?.titleIndex, 2);
    await f.mutate(target, { type: 'row.add', row: { id: 'unreferenced-preview', cells: { title: 'Other row', amount: 167803994 },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });

    const relationScope = { propertyId: 'related', keys: [`value:${JSON.stringify(targetRow)}`] };
    await f.mutate(source, { type: 'view.update', id: owner.defaultViewId, patch: {
      type: 'chart',
      chart: { categoryProperty: 'related', hiddenCategories: relationScope },
    } });
    await f.mutate(source, { type: 'view.add', view: {
      ...owner.views[0],
      id: 'drilldown',
      name: 'Chart rows',
      chartSlices: [{ category: relationScope }, {
        category: { propertyId: 'derived', keys: [`value:${secretAmount + 1}`] },
      }],
    } });
    const relatedGroupKey = `value:${JSON.stringify(targetRow)}`;
    await f.mutate(source, { type: 'view.add', view: {
      ...owner.views[0],
      id: 'grouped',
      name: 'Grouped rows',
      type: 'list',
      groupBy: 'related',
      groupSettings: { propertyId: 'related', hidden: [`list:${JSON.stringify([targetRow])}`] },
    } });
    assert.deepEqual((await f.get(source)).views.find(({ id }) => id === 'grouped')
      ?.groupSettings?.hidden, [relatedGroupKey]);

    const slug = await f.publish(source),
      privateSnapshot = await f.readPublic(slug);
    assert.equal(privateSnapshot.type, 'database');
    assert.equal(privateSnapshot.title, 'Public projects');
    assert.equal(privateSnapshot.data.rows[0]?.cells.title, 'Visible local task');
    assert.equal(privateSnapshot.data.rows[0]?.cells.cost, 3);
    assert.equal(privateSnapshot.data.computed?.local?.double, 6);
    assert.deepEqual(privateSnapshot.data.rows[0]?.cells.related, []);
    assert.equal(privateSnapshot.data.relationOptions?.related, undefined);
    assert.equal(privateSnapshot.data.schema.properties.find(({ id }) => id === 'related')?.relation?.displayPropertyIds, undefined);
    assert.deepEqual(privateSnapshot.data.views[0]?.chart?.hiddenCategories?.keys, []);
    assert.deepEqual(privateSnapshot.data.views.find(({ id }) => id === 'grouped')
      ?.groupSettings?.hidden, []);
    assert.deepEqual(privateSnapshot.data.views.find((view) => view.id === 'drilldown')?.chartSlices
      ?.map((slice) => slice.category?.keys), [[], []]);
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
    assert.deepEqual(publicSnapshot.data.relationOptions?.related?.find(({ id }) => id === targetRow)?.displayValues?.map(({ value }) => value), [secretAmount]);
    assert.equal(publicSnapshot.data.relationOptions?.related?.find(({ id }) => id === 'unreferenced-preview')?.displayValues, undefined);
    assert.deepEqual(publicSnapshot.data.schema.properties.find(({ id }) => id === 'related')?.relation?.displayPropertyIds, ['amount']);
    assert.equal(publicSnapshot.data.relationOptions?.related?.find(({ id }) => id === targetRow)?.titleIndex, 1);
    assert.equal(publicSnapshot.data.schema.properties.find(({ id }) => id === 'related')?.relation?.displayPropertyOrder, undefined);
    assert.ok(!publicSnapshot.content.includes('hidden_order_only'));
    assert.ok(!publicSnapshot.content.includes('167803994'));
    assert.deepEqual(publicSnapshot.data.views[0]?.chart?.hiddenCategories, relationScope);
    assert.deepEqual(publicSnapshot.data.views.find(({ id }) => id === 'grouped')
      ?.groupSettings?.hidden, [relatedGroupKey]);
    assert.deepEqual(publicSnapshot.data.views.find((view) => view.id === 'drilldown')?.chartSlices
      ?.map((slice) => slice.category?.keys), [relationScope.keys, [`value:${secretAmount + 1}`]]);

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

test('database publication freezes accessible row bodies and exact tab views until republishing', async () => {
  const f = await fixture();
  try {
    const root = await f.create('Host projects');
    const external = await f.create('Link-shared tasks');
    const privateTarget = await f.create('Independently published but private');
    const setAccess = async (id: string, access: 'link' | 'restricted') => {
      const response = await f.req(`/api/pages/${id}/sharing`, 'PUT', { access, permission: 'view' });
      assert.equal(response.status, 200, await response.clone().text());
    };
    const addRow = (page: Page, id: string, cells: Record<string, string | string[]>) => {
      const now = new Date().toISOString();
      return f.mutate(page, { type: 'row.add', row: { id, cells, createdAt: now, updatedAt: now } });
    };
    const materialize = async (id: string) => {
      const response = await f.req(`/api/database/${root.id}/row/${id}/page`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { pageId: string }).pageId;
    };
    const saveBody = async (id: string, text: string) => {
      const content = JSON.stringify([{
        id: 'row-body', type: 'paragraph', props: {}, children: [], content: [{ type: 'text', text, styles: {} }],
      }]);
      const current = await f.req(`/api/pages/${id}`);
      assert.equal(current.status, 200);
      const response = await f.req(`/api/pages/${id}/content`, 'PUT', { content }, {
        'If-Match': current.headers.get('ETag')!,
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await addRow(root, 'one', { title: 'Host item' });
    await addRow(root, 'two', { title: 'Other host item' });
    const firstPage = await materialize('one');
    const secondPage = await materialize('two');
    await saveBody(firstPage, 'Initial shared item body');
    await saveBody(secondPage, 'Unshared item body');
    await setAccess(firstPage, 'link');

    await addRow(privateTarget, 'hidden-relation-row', { title: 'Private lookup value' });
    const privateData = await f.get(privateTarget);
    const privateSlug = await f.publish(privateTarget);
    assert.equal((await f.readPublic(privateSlug)).data.rows[0].cells.title, 'Private lookup value');
    const externalData = await f.mutate(external, {
      type: 'property.add', property: { id: 'private', name: 'Private lookup', type: 'relation', relation: { databaseId: privateTarget.id } },
    });
    await f.mutate(external, {
      type: 'property.add', property: { id: 'person', name: 'Person', type: 'person' },
    });
    await addRow(external, 'included', { title: 'Included in saved view', private: ['hidden-relation-row'], person: ['owner'] });
    await addRow(external, 'excluded', { title: 'Omitted by saved view' });
    await f.mutate(external, { type: 'view.duplicate', id: externalData.defaultViewId, newId: 'filtered', name: 'Selected saved view' });
    const prepared = await f.mutate(external, {
      type: 'view.update', id: 'filtered', patch: { filters: [{ id: 'title-filter', propertyId: 'title', operator: 'starts_with', value: 'Included' }] },
    });
    await setAccess(external.id, 'link');
    await f.mutate(external, { type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } });
    await f.mutate(external, { type: 'database.rowLayout.tabs', operation: { type: 'add', tab: {
      id: 'nested', name: 'Nested tab should not be expanded', sourceId: external.id, viewId: 'filtered',
    } } });
    const blockId = crypto.randomUUID();
    const linked = await f.req(`/api/database/${external.id}/linked`, 'POST', {
      id: blockId, pageId: firstPage, view: { ...prepared.views.find(({ id }) => id === 'filtered'), id: blockId },
    });
    assert.equal(linked.status, 200, await linked.clone().text());

    const host = await f.mutate(root, { type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } });
    const localTab = { id: 'local', name: 'Own table', sourceId: root.id, viewId: host.defaultViewId };
    const externalTab = { id: 'external', name: 'External saved view', sourceId: external.id, viewId: 'filtered' };
    const privateTab = { id: 'private', name: 'Unshared title', sourceId: privateTarget.id, viewId: privateData.defaultViewId };
    for (const tab of [localTab, externalTab, privateTab])
      await f.mutate(root, { type: 'database.rowLayout.tabs', operation: { type: 'add', tab } });

    const publish = async () => {
      const response = await f.req(`/api/hosting/pages/${root.id}/publication`, 'PUT', {
        title: 'Host layout', content: JSON.stringify({ publishedRowLayout: { views: {}, bodies: { two: 'Fake client body' } } }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { publication: { slug: string } }).publication.slug;
    };
    const slug = await publish();
    const frozen = await f.readPublic(slug);
    assert.deepEqual(frozen.data.rowLayoutTabs, { enabled: true, tabs: [localTab, externalTab] });
    const layout = frozen.data.publishedRowLayout;
    assert.ok(layout);
    assert.deepEqual(Object.keys(layout.views), ['local', 'external']);
    assert.deepEqual(layout.views.local.rows.map(({ id }) => id), ['one', 'two']);
    const exact = layout.views.external;
    assert.deepEqual(exact.views.map(({ id }) => id), ['filtered']);
    assert.deepEqual(exact.rows.map(({ id }) => id), ['included']);
    assert.equal(exact.permission, 'view');
    assert.equal(exact.rowLayoutTabs, undefined);
    assert.equal(exact.publishedRowLayout, undefined);
    assert.equal(exact.rows[0].cells.person, undefined);
    assert.equal(exact.rows[0].createdBy, undefined);
    const serializedView = JSON.stringify(exact);
    for (const privateValue of [privateTarget.id, 'hidden-relation-row', 'Private lookup value', 'Omitted by saved view'])
      assert.equal(serializedView.includes(privateValue), false, privateValue);
    assert.deepEqual(Object.keys(layout.bodies ?? {}), ['one']);
    const blocks = JSON.parse(layout.bodies!.one) as Array<{ type: string; props: Record<string, string>; content?: Array<{ text?: string }> }>;
    assert.ok(blocks.some((block) => block.content?.some(({ text }) => text === 'Initial shared item body')));
    const embedded = blocks.find(({ type }) => type === 'linkedDatabase');
    assert.ok(embedded);
    assert.equal(embedded.props.linkedViewId, undefined);
    const embeddedData = JSON.parse(embedded.props.linkedSnapshot) as DbData;
    assert.deepEqual(embeddedData.rows.map(({ id }) => id), ['included']);
    assert.equal(embeddedData.rowLayoutTabs, undefined);
    assert.equal(embeddedData.publishedRowLayout, undefined);
    for (const privateValue of ['Unshared item body', 'Fake client body', 'Unshared title', 'Nested tab should not be expanded'])
      assert.equal(frozen.content.includes(privateValue), false, privateValue);

    await saveBody(firstPage, 'Changed shared item body');
    await f.mutate(external, { type: 'row.update', id: 'included', cells: { title: 'Changed source title' } });
    await setAccess(external.id, 'restricted');
    await setAccess(firstPage, 'restricted');
    assert.equal((await f.readPublic(slug)).content, frozen.content);
    assert.equal(await publish(), slug);
    const revoked = (await f.readPublic(slug)).data;
    assert.deepEqual(revoked.rowLayoutTabs, { enabled: true, tabs: [localTab] });
    assert.deepEqual(Object.keys(revoked.publishedRowLayout?.views ?? {}), ['local']);
    assert.equal(revoked.publishedRowLayout?.bodies, undefined);

    await setAccess(root.id, 'link');
    await setAccess(external.id, 'link');
    assert.equal(await publish(), slug);
    const refreshed = (await f.readPublic(slug)).data;
    assert.deepEqual(refreshed.publishedRowLayout?.views.external.rows, []);
    assert.ok(refreshed.publishedRowLayout?.bodies?.one.includes('Changed shared item body'));
    assert.ok(refreshed.publishedRowLayout?.bodies?.two.includes('Unshared item body'));

    const beforeOversize = (await f.readPublic(slug)).content;
    for (const id of ['large-one', 'large-two']) {
      await addRow(root, id, { title: 'Large item' });
      await saveBody(await materialize(id), '한'.repeat(700_000));
    }
    const oversized = await f.req(`/api/hosting/pages/${root.id}/publication`, 'PUT', { title: 'Oversized', content: '{}' });
    assert.equal(oversized.status, 400);
    assert.deepEqual(await oversized.json(), { error: 'Publication is too large' });
    assert.equal((await f.readPublic(slug)).content, beforeOversize);
  } finally {
    await f.close();
  }
});
