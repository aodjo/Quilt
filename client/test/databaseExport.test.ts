import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { normalizeDatabase } from '../../worker/src/lib/database';
import { exportDatabase, type DatabaseExportPage } from '../src/lib/databaseExport';

async function entries(blob: Blob) {
  return Object.fromEntries(Object.entries(unzipSync(new Uint8Array(await blob.arrayBuffer())))
    .map(([name, contents]) => [name, Buffer.from(contents).toString('utf8')]));
}

test('ZIP CSV keeps view order, human property labels, Unicode, and spreadsheet-safe cells', async () => {
  const data = normalizeDatabase({
    title: '../팀/업무',
    schema: { properties: [
      { id: 'title', type: 'title', name: '@제목' },
      { id: 'amount', type: 'number', name: '금액' },
      { id: 'done', type: 'checkbox', name: '완료' },
      { id: 'person', type: 'person', name: '담당' },
      { id: 'relation', type: 'relation', name: '관계', relation: { databaseId: 'target' } },
      { id: 'status', type: 'status', name: '상태', options: [{ id: 'ready', name: '준비', color: 'blue' }] },
      { id: 'date', type: 'date', name: '날짜' },
      { id: 'formula', type: 'formula', name: '수식', formula: 'prop("금액")' },
      { id: 'phone', type: 'phone_number', name: '전화' },
      { id: 'hidden', type: 'text', name: '숨김' },
    ] },
    rows: [
      { id: 'drop', cells: { title: 'Filtered row', amount: -30 } },
      { id: 'record', cells: { title: '\u200b=수식,"인용"\n다음 줄', amount: -12, done: true,
        person: ['known_person', 'hidden_person'], relation: ['known_row', 'hidden_row'], status: 'ready',
        date: '2026-12-04/2026-12-06', phone: '+82 10 1234', hidden: 'Hidden body' } },
    ],
    views: [{ id: 'default', name: 'Filtered view', type: 'table',
      propertyOrder: ['amount', 'title', 'done', 'person', 'relation', 'status', 'date', 'formula', 'phone', 'hidden'],
      hiddenProperties: ['hidden'], filters: [{ id: 'cutoff', propertyId: 'amount', operator: 'gte', value: -12 }],
    }],
  });
  data.computed = { record: { formula: -24 } };
  data.relationOptions = { relation: [{ id: 'known_row', title: '보이는 행' }] };
  const { filename, blob } = await exportDatabase({
    data, view: data.views[0], databaseId: 'host', includeSubpages: false, createFolders: true,
    choices: {
      person: [{ id: 'known_person', title: '김 담당' }],
      relation: [{ id: 'known_row', title: 'Override' }, { id: 'hidden_row', title: 'Unauthorized' }],
    }, loadPage: async () => assert.fail('CSV-only export should not read row bodies'),
  });
  assert.equal(filename, '_팀_업무.zip');
  assert.equal(blob.type, 'application/zip');
  const files = await entries(blob);
  assert.deepEqual(Object.keys(files), ['_팀_업무.csv']);
  assert.equal(files['_팀_업무.csv'], `\uFEFF금액,'@제목,완료,담당,관계,상태,날짜,수식,전화\r\n-12,"'\u200b=수식,""인용""\n다음 줄",true,김 담당,보이는 행,준비,2026-12-04/2026-12-06,-24,'+82 10 1234\r\n`);
});

test('ZIP revalidates parentage before including Markdown and safely allocates nested and duplicate filenames', async () => {
  const data = normalizeDatabase({
    title: '업무',
    schema: { properties: [{ id: 'title', type: 'title', name: '제목' }] },
    rows: [
      { id: 'first', pageId: 'readable', cells: { title: '같은 이름' } },
      { id: 'lazy', cells: { title: '같은 이름' } },
      { id: 'foreign', pageId: 'foreign_body', cells: { title: 'Moved body' } },
      { id: 'missing', pageId: 'missing_body', cells: { title: 'Missing body' } },
    ],
  });
  const content = JSON.stringify([
    { id: 'heading', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Read the row', styles: { bold: true } }], children: [] },
    { id: 'notes', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'No executable links', styles: { link: 'javascript:alert(1)' } }], children: [] },
    { id: 'code', type: 'codeBlock', props: { language: 'text' }, content: [{ type: 'text', text: '```\ncode', styles: {} }], children: [] },
    { id: 'linked', type: 'linkedDatabase', props: { linkedViewId: '88888888-8888-4888-8888-888888888888' }, content: [], children: [] },
  ]);
  const pages: DatabaseExportPage[] = [
    { id: 'readable', title: 'Untyped caption', parentId: 'source', type: 'doc', content,
      childIds: ['nested', 'wrong_nested', 'unwanted_database', 'readable'] },
    { id: 'nested', title: 'CON', parentId: 'readable', type: 'doc', content: 'A nested document' },
    { id: 'wrong_nested', title: 'Moved away', parentId: 'somewhere_else', type: 'doc', content: 'Foreign child text' },
    { id: 'foreign_body', title: 'Foreign', parentId: 'outside', type: 'doc', content: 'Foreign row text' },
    { id: 'unwanted_database', title: 'Sensitive DB', parentId: 'readable', type: 'database', content: 'Foreign database JSON' },
  ];
  const options = { data, view: data.views[0], databaseId: 'source', includeSubpages: true, createFolders: true,
    loadPage: async (id: string) => pages.find((page) => page.id === id) ?? null };
  const zipped = await exportDatabase(options);
  assert.deepEqual(new Uint8Array(await zipped.blob.arrayBuffer()), new Uint8Array(await (await exportDatabase(options)).blob.arrayBuffer()));
  const files = await entries(zipped.blob);
  assert.deepEqual(Object.keys(files), ['업무.csv', '업무/같은 이름.md', '업무/같은 이름/_CON.md', '업무/같은 이름 (2).md']);
  assert.equal(files['업무/같은 이름.md'], '# 같은 이름\n\n## **Read the row**\n\nNo executable links\n\n````text\n```\ncode\n````\n');
  assert.equal(files['업무/같은 이름/_CON.md'], '# CON\n\nA nested document\n');
  assert.equal(files['업무/같은 이름 (2).md'], '# 같은 이름\n');
  const flat = await entries((await exportDatabase({ ...options, createFolders: false })).blob);
  assert.deepEqual(Object.keys(flat), ['업무.csv', '같은 이름.md', '_CON.md', '같은 이름 (2).md']);
});

test('a saved view that only shows sub-items exports those rows and their pages', async () => {
  const data = normalizeDatabase({
    title: '작업', subItemsEnabled: true,
    schema: { properties: [{ id: 'title', type: 'title', name: '제목' }] },
    rows: [
      { id: 'parent', cells: { title: '상위 작업' } },
      { id: 'child', parentRowId: 'parent', cells: { title: '하위 작업' } },
      { id: 'other', cells: { title: '다른 작업' } },
    ],
    views: [{ id: 'children', name: '하위 작업', type: 'table', subItemsFilter: 'children' }],
  });
  const { blob } = await exportDatabase({
    data, view: data.views[0], databaseId: 'source', includeSubpages: true, createFolders: false,
  });
  const files = await entries(blob);
  assert.deepEqual(Object.keys(files), ['작업.csv', '하위 작업.md']);
  assert.equal(files['작업.csv'].split('\r\n')[1], '하위 작업');
});
