import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../../client/test/ts-resolve.ts';
import type { Block } from '../../client/src/lib/editor/block-types.ts';
import type { WorkspaceCopyContentMaps } from '../src/lib/workspace-copy-content.ts';

const { chartValueKey } = await import('../src/lib/database-chart.ts');
const { normalizeDatabase } = await import('../src/lib/database.ts');
const {
  copyWorkspaceAssetUrl, copyWorkspaceDatabase, copyWorkspaceDatabaseView, copyWorkspaceDocument,
} = await import('../src/lib/workspace-copy-content.ts');

const oldLink = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const newLink = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const maps: WorkspaceCopyContentMaps = {
  pageIds: new Map([['db', 'copy_db'], ['page_A', 'copy_page_A'], ['other', 'copy_other']]),
  rowIds: new Map([
    ['db', new Map([['row_a', 'copy_a'], ['row_b', 'copy_b']])],
    ['other', new Map([['row_out', 'copy_out']])],
  ]),
  linkedViewIds: new Map([[oldLink, newLink]]),
  assetIds: new Map([['old.png', 'copy.png']]),
  userIds: new Set(['shared_member']),
  origin: 'https://quilt.example',
};

test('copies planned document references without transferring source ACL links or snapshots', () => {
  const content = JSON.stringify([{
    id: 'start',
    type: 'paragraph',
    props: {},
    content: [
      { type: 'text', text: 'saved view', styles: {
        bold: true, link: '/l/db?row=row_b&view=default&comment=old_thread#target',
      } },
      { type: 'text', text: 'missing source', styles: { link: '/l/private?row=secret' } },
      { type: 'text', text: 'upload', styles: { link: 'https://quilt.example/uploads/old.png' } },
      { type: 'text', text: 'external', styles: { link: 'https://outside.example/uploads/old.png' } },
      { type: 'text', text: 'linked view', styles: { link: `/db?linkedView=${oldLink}` } },
      { type: 'mention', mentionType: 'page', id: 'page_A', name: '항목' },
      { type: 'mention', mentionType: 'user', id: 'shared_member', name: '유지' },
      { type: 'mention', mentionType: 'user', id: 'source_member', name: '참여자' },
    ],
    children: [
      { id: 'target', type: 'linkedDatabase', props: {
        linkedViewId: oldLink, linkedDisplay: 'page', linkedSnapshot: 'source_snapshot',
      }, content: [], children: [] },
      { id: 'omitted_link', type: 'linkedDatabase', props: {
        linkedViewId: '11111111-1111-4111-8111-111111111111',
      }, content: [], children: [] },
      { id: 'possible_image', type: 'urlEmbed', props: { url: '/uploads/other.webp' },
        content: [], children: [] },
    ],
  }]);
  const result = copyWorkspaceDocument(content, maps);
  const [root] = JSON.parse(result) as Block[];
  assert.ok(root);
  assert.equal(root.id, 'start');
  assert.deepEqual(root.content.map((item) => item.type === 'text' ? item.styles.link : item.id), [
    '/copy_db?row=copy_b&view=default#target',
    undefined,
    '/uploads/copy.png',
    'https://outside.example/uploads/old.png',
    `/copy_db?linkedView=${newLink}`,
    'copy_page_A', 'shared_member', undefined,
  ]);
  assert.equal(root.content[0]?.type === 'text' && root.content[0].styles.bold, true);
  assert.deepEqual(root.content.at(-1), { type: 'text', text: '@참여자', styles: {} });
  assert.deepEqual(root.children.map((child) => [child.id, child.type]), [
    ['target', 'linkedDatabase'], ['omitted_link', 'paragraph'], ['possible_image', 'paragraph'],
  ]);
  assert.equal(root.children[0]?.props.linkedViewId, newLink);
  assert.equal(root.children[0]?.props.linkedDisplay, 'page');
  assert.doesNotMatch(result, /source_snapshot|source_member|old_thread|secret/);
  assert.equal(copyWorkspaceAssetUrl('/uploads/old.png?token=private', maps), '/uploads/copy.png');
  assert.equal(copyWorkspaceAssetUrl('https://quilt.example/uploads/other.webp', maps), undefined);
  assert.throws(() => copyWorkspaceDocument('{"format":"markdown","content":4}', maps));
  assert.throws(() => copyWorkspaceDocument(btoa(String.fromCharCode(1) + 'x'.repeat(48)), maps));
  assert.equal(copyWorkspaceDocument(' [] ', maps), '[]');
  assert.equal(copyWorkspaceDocument('{"format":"markdown","content":""}', maps), '[]');
});

test('copies DB structure, exact scoped mappings, and preserves only resolvable configuration', () => {
  const date = '2026-12-01T04:00:00.000Z';
  const source = normalizeDatabase({
    version: 2, revision: 9, title: '원본',
    schema: { properties: [
      { id: 'title', name: 'Title', type: 'title' },
      { id: 'name', name: 'Select', type: 'select', options: [{ id: 'one', name: '하나', color: 'blue' }] },
      { id: 'self', name: 'Self', type: 'relation', relation: { databaseId: 'db' } },
      { id: 'remote', name: 'Remote', type: 'relation', relation: { databaseId: 'other' } },
      { id: 'private', name: 'Foreign', type: 'relation', relation: { databaseId: 'outside_db' } },
      { id: 'person', name: 'People', type: 'person' },
      { id: 'file', name: 'File', type: 'file' },
      { id: 'url', name: 'URL', type: 'url' },
      { id: 'roll', name: 'Rollup', type: 'rollup',
        rollup: { relationPropertyId: 'remote', propertyId: 'blocked', aggregation: 'count' } },
      { id: 'okroll', name: 'Title Count', type: 'rollup',
        rollup: { relationPropertyId: 'remote', propertyId: 'title', aggregation: 'count' } },
    ] },
    rows: [
      { id: 'row_a', cells: {
        title: '행 A', name: 'one', private: ['secret_row'], self: ['row_b', 'omitted'],
        remote: ['row_out'], person: ['source_member', 'shared_member'],
        file: ['/uploads/old.png', '/uploads/missing.png'],
        url: 'https://quilt.example/l/db?row=row_b',
      }, createdAt: date, updatedAt: date, createdBy: 'source_member', updatedBy: 'source_member',
      pageId: 'page_A', templateRequestHash: 'f'.repeat(64) },
      { id: 'row_b', cells: { title: '행 B' }, createdAt: date, updatedAt: date,
        parentRowId: 'row_a', dependsOn: ['row_a', 'omitted'] },
      { id: 'omitted', cells: { title: 'unplanned row' }, createdAt: date, updatedAt: date },
    ],
    views: [{
      id: 'default', type: 'board', name: 'Board', groupBy: 'self',
      groupSettings: { propertyId: 'self', sort: 'manual', order: [chartValueKey('row_b'), chartValueKey('omitted')] },
      rowOrder: ['row_b', 'omitted', 'row_a'], propertyOrder: ['title', 'private', 'remote'],
      widths: { private: 90, remote: 145 }, sorts: [{ propertyId: 'private', direction: 'asc' }],
      filters: [
        { id: 'f_a', propertyId: 'self', operator: 'contains', value: 'row_b' },
        { id: 'f_b', propertyId: 'person', operator: 'not_contains', value: 'source_member' },
        { id: 'f_c', propertyId: 'url', operator: 'contains', value: 'example' },
      ],
      conditionalColors: [
        { condition: { id: 'p_a', propertyId: 'remote', operator: 'contains', value: 'row_out' },
          color: 'blue', applyTo: 'row' },
        { condition: { id: 'p_b', propertyId: 'person', operator: 'contains', value: 'source_member' },
          color: 'pink', applyTo: 'row' },
      ],
    }],
    defaultViewId: 'default', subItemsEnabled: true,
    rowPinnedProperties: ['private', 'person'],
    rowPropertyVisibility: { private: 'hide', file: 'hideIfEmpty' },
    rowLayoutTabs: { enabled: true, tabs: [
      { id: 'tab_a', name: 'Related', sourceId: 'other', viewId: 'default', relationPropertyId: 'back' },
      { id: 'tab_b', name: 'Uncopied', sourceId: 'outside_db', viewId: 'default' },
      { id: 'tab_c', name: 'Missing', sourceId: 'other', viewId: 'missing' },
    ] },
    templates: [{ id: 'tpl', name: 'Template', cells: { title: '기본', self: ['row_a'] }, content: '[]' }],
    defaultTemplateId: 'tpl', structureLock: { unlockedFor: ['source_member'] },
  });
  const other = normalizeDatabase({
    schema: { properties: [
      { id: 'title', name: 'Title', type: 'title' },
      { id: 'back', name: 'Back', type: 'relation', relation: { databaseId: 'db' } },
      { id: 'blocked', name: 'Blocked', type: 'relation', relation: { databaseId: 'outside_db' } },
    ] }, rows: [],
  });
  const context = { ...maps, sourceDatabases: new Map([['db', source], ['other', other]]) };
  const original = JSON.stringify(source);
  const copied = copyWorkspaceDatabase(source, 'db', context);
  const [a, b] = copied.rows;
  assert.ok(a && b);
  assert.deepEqual([a.id, b.id], ['copy_a', 'copy_b']);
  assert.equal(a.pageId, 'copy_page_A');
  assert.equal(a.createdBy, undefined);
  assert.equal(a.templateRequestHash, undefined);
  assert.deepEqual(a.cells, {
    title: '행 A', name: 'one', self: ['copy_b'], remote: ['copy_out'],
    person: ['shared_member'], file: ['/uploads/copy.png'],
    url: 'https://quilt.example/copy_db?row=copy_b',
  });
  assert.equal(b.parentRowId, 'copy_a');
  assert.deepEqual(b.dependsOn, ['copy_a']);
  assert.equal(copied.revision, 0);
  assert.equal(copied.structureLock, undefined);
  assert.equal(copied.defaultTemplateId, 'tpl');
  assert.deepEqual(copied.templates?.[0]?.cells, { title: '기본', self: ['copy_a'] });
  assert.deepEqual(copied.rowPinnedProperties, ['person']);
  assert.deepEqual(copied.rowPropertyVisibility, { file: 'hideIfEmpty' });
  assert.deepEqual(copied.rowLayoutTabs?.tabs, [{
    id: 'tab_a', name: 'Related', sourceId: 'copy_other', viewId: 'default', relationPropertyId: 'back',
  }]);
  assert.equal(copied.schema.properties.find(({ id }) => id === 'self')?.relation?.databaseId, 'copy_db');
  assert.equal(copied.schema.properties.find(({ id }) => id === 'remote')?.relation?.databaseId, 'copy_other');
  assert.equal(copied.schema.properties.find(({ id }) => id === 'okroll')?.rollup?.propertyId, 'title');
  assert.ok(copied.schema.properties.every(({ id }) => id !== 'private' && id !== 'roll'));
  const [view] = copied.views;
  assert.ok(view);
  assert.deepEqual(view.rowOrder, ['copy_b', 'copy_a']);
  assert.deepEqual(view.groupSettings?.order, [chartValueKey('copy_b')]);
  assert.deepEqual(view.filters.flatMap((filter) => 'value' in filter ? [filter.value] : []),
    ['copy_b', 'example']);
  assert.deepEqual(view.conditionalColors?.map(({ condition }) => condition.value), ['copy_out']);
  assert.deepEqual(view.widths, { remote: 145 });
  assert.deepEqual(view.sorts, []);
  const linked = copyWorkspaceDatabaseView(source.views[0]!, source, 'db', context);
  assert.deepEqual(linked.filters, view.filters);
  assert.deepEqual(linked.rowOrder, view.rowOrder);
  assert.equal(JSON.stringify(source), original);
});
