import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { normalizeDatabase } from '../../worker/src/lib/database';
import type { Comment } from '../src/lib/api';
import { exportDatabase, exportDocument, type DatabaseExportPage } from '../src/lib/databaseExport';

async function entries(blob: Blob) {
  return Object.fromEntries(Object.entries(unzipSync(new Uint8Array(await blob.arrayBuffer())))
    .map(([name, contents]) => [name, Buffer.from(contents).toString('utf8')]));
}

test('ordinary exports keep the root body without an artificial table or fetching excluded children', async () => {
  const page: DatabaseExportPage = { id: 'root', title: 'Ordinary document', type: 'doc', parentId: null,
    content: JSON.stringify([{ id: 'body', type: 'paragraph', props: {}, content: [
      { type: 'text', text: '<body> & notes', styles: { bold: true } },
      { type: 'text', text: ' unsafe link', styles: { link: 'javascript:alert(1)' } },
    ], children: [] }]), childIds: ['excluded'] };
  const options = { page, includeSubpages: false, createFolders: true,
    loadPage: async () => assert.fail('A nonrecursive export must not load subpages') };
  const [markdown, html] = await Promise.all([
    exportDocument(options), exportDocument({ ...options, format: 'html' }),
  ]);
  assert.equal(markdown.filename, 'Ordinary document.zip');
  assert.equal(html.filename, markdown.filename);
  const markdownFiles = await entries(markdown.blob), htmlFiles = await entries(html.blob);
  assert.deepEqual(Object.keys(markdownFiles), ['Ordinary document.md']);
  assert.deepEqual(Object.keys(htmlFiles), ['Ordinary document.html']);
  assert.match(markdownFiles['Ordinary document.md'], /\*\*\\<body\\> & notes\*\* unsafe link/);
  assert.match(htmlFiles['Ordinary document.html'], /<p id="body"><strong>&lt;body&gt; &amp; notes<\/strong> unsafe link<\/p>/);
  assert.doesNotMatch(htmlFiles['Ordinary document.html'], /javascript:|<table/);
  await assert.rejects(exportDocument({ ...options, page: { ...page, wrappedKey: 'wrapped' } }), /could not be exported/);
});

test('ordinary archives include authorized mixed descendants, linked views and relative assets', async () => {
  const linkedId = '88888888-8888-4888-8888-888888888888';
  const source = normalizeDatabase({ title: 'Projects', schema: { properties: [{ id: 'title', type: 'title', name: 'Title' }] }, rows: [
    { id: 'included', pageId: 'row-doc', cells: { title: 'Visible project' } },
    { id: 'filtered', pageId: 'filtered-doc', cells: { title: 'Excluded project' } },
  ], views: [{ id: 'default', name: 'Default', type: 'table', propertyOrder: ['title'],
    filters: [{ id: 'visible', propertyId: 'title', operator: 'contains', value: 'Visible' }] }] });
  const linked = normalizeDatabase({ title: 'Saved linked source',
    schema: { properties: [{ id: 'title', type: 'title', name: 'Title' }] },
    rows: [{ id: 'notice', cells: { title: 'Authorized linked row' } }] });
  const page: DatabaseExportPage = { id: 'root', title: 'Plan', type: 'doc', parentId: null,
    content: JSON.stringify([
      { id: 'target', type: 'paragraph', props: {}, content: [
        { type: 'text', text: 'Project list', styles: { link: '/projects' } },
        { type: 'text', text: 'Diagram upload', styles: { link: '/uploads/diagram.png' } },
        { type: 'text', text: 'Unrelated page', styles: { link: '/foreign' } },
      ], children: [] },
      { id: 'diagram', type: 'urlEmbed', props: { url: '/uploads/diagram.png' }, content: [], children: [
        { id: 'caption', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Child text to preserve', styles: {} }], children: [] },
      ] },
      { id: 'linked', type: 'linkedDatabase', props: { linkedViewId: linkedId }, content: [], children: [] },
    ]), childIds: ['projects', 'foreign', 'wrapped'] };
  const pages: DatabaseExportPage[] = [
    { id: 'projects', title: 'Projects', type: 'database', parentId: 'root', content: '',
      database: { data: source, view: source.views[0] } },
    { id: 'row-doc', title: 'Project document', type: 'doc', parentId: 'projects', content: 'Project body text', childIds: ['nested-note'] },
    { id: 'nested-note', title: 'Project note', type: 'doc', parentId: 'row-doc', content: 'Nested note body' },
    { id: 'foreign', title: 'Other hierarchy', type: 'doc', parentId: 'unrelated', content: 'Hidden body text' },
    { id: 'wrapped', title: 'Encrypted child', type: 'doc', parentId: 'root', wrappedKey: 'wrapped', content: 'Encrypted body' },
  ];
  const options = { page, includeSubpages: true, createFolders: true,
    loadPage: async (id: string) => {
      assert.notEqual(id, 'filtered-doc');
      return pages.find((item) => item.id === id) ?? null;
    },
    loadLinkedView: async (id: string, linkId: string) => {
      assert.deepEqual([id, linkId], ['root', linkedId]);
      return { data: linked, view: linked.views[0], sourceId: 'linked-source' };
    },
    loadAsset: async (url: string) => {
      assert.equal(url, '/uploads/diagram.png');
      return { name: 'Diagram PNG.png', bytes: new Uint8Array([0x61, 0x62, 0x63]) };
    },
  };
  const markdown = await entries((await exportDocument(options)).blob);
  assert.match(markdown['Plan.md'], /\[Project list\]\(<Plan\/Projects\.csv>\)/);
  assert.match(markdown['Plan.md'], /\[Diagram upload\]\(<assets\/Diagram%20PNG\.png>\)/);
  assert.match(markdown['Plan.md'], /\[Saved linked source\]\(<Plan\/Saved%20linked%20source\.csv>\)/);
  assert.doesNotMatch(markdown['Plan.md'], /\/foreign/);
  assert.match(markdown['Plan/Projects.csv'], /Visible project/);
  assert.doesNotMatch(markdown['Plan/Projects.csv'], /Excluded project/);
  assert.match(markdown['Plan/Projects/Visible project.md'], /Project body text/);
  assert.match(markdown['Plan/Projects/Visible project/Project note.md'], /Nested note body/);
  assert.match(markdown['Plan/Saved linked source.csv'], /Authorized linked row/);
  assert.equal(markdown['assets/Diagram PNG.png'], 'abc');
  const html = await entries((await exportDocument({ ...options, format: 'html' })).blob);
  assert.match(html['Plan.html'], /href="Plan\/Projects\.html"/);
  assert.match(html['Plan.html'], /href="assets\/Diagram%20PNG\.png"/);
  assert.match(html['Plan.html'], /Authorized linked row/);
  assert.match(html['Plan/Projects.html'], /href="Projects\/Visible%20project\.html"/);
  assert.match(html['Plan/Projects/Visible project/Project note.html'], /Nested note body/);
  assert.doesNotMatch(Object.values(html).join(' '), /Excluded project|Hidden body text|Encrypted body/);
  for (const format of ['markdown', 'html'] as const) {
    const collision = await entries((await exportDocument({ ...options, format, page: { ...page, title: 'Assets' } })).blob);
    assert.equal(collision['assets (2)/Diagram PNG.png'], 'abc');
    assert(Object.keys(collision).some((name) => name.startsWith('Assets/Projects.')));
    const noFiles = await entries((await exportDocument({ ...options, format, includeFiles: false,
      loadAsset: async () => assert.fail('Files must not be loaded when excluded') })).blob);
    assert(!Object.keys(noFiles).some((name) => name.startsWith('assets/')));
    const body = noFiles[`Plan.${format === 'html' ? 'html' : 'md'}`];
    assert.doesNotMatch(body, /assets\/Diagram|\/uploads\/diagram/);
    assert.match(body, /Diagram upload/);
    assert.match(body, /Child text to preserve/);
  }
});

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

test('database and linked view exports use localized rollup durations and preserve ordinary dates', async () => {
  const data = normalizeDatabase({
    title: 'Tasks',
    schema: { properties: [
      { id: 'title', type: 'title', name: 'Task' },
      { id: 'date', type: 'date', name: 'Date' },
      { id: 'duration', type: 'rollup', name: 'Duration',
        rollup: { relationPropertyId: 'related', propertyId: 'linked-date', aggregation: 'date_range' } },
      { id: 'related', type: 'relation', name: 'Related', relation: { databaseId: 'linked-db' } },
    ] },
    rows: [
      { id: 'example', cells: { title: 'Duration sample', date: '2026-12-07' } },
      { id: 'empty', cells: { title: 'Empty duration' } },
      { id: 'filtered', cells: { title: 'Excluded' } },
    ],
    views: [{ id: 'export', type: 'table', name: 'Export view', hiddenProperties: ['related'],
      filters: [{ id: 'include', propertyId: 'title', operator: 'contains', value: 'duration' }] }],
  });
  const range = '2026-12-07T10:00:00+09:00/2026-12-07T13:00:00+09:00';
  data.computed = { example: { duration: range }, empty: { duration: null } };
  const view = data.views[0];
  const linkedViewId = '88888888-8888-4888-8888-888888888888';
  const page: DatabaseExportPage = { id: 'doc', title: 'Report', type: 'doc', parentId: null,
    content: JSON.stringify([{ id: 'inline', type: 'linkedDatabase', props: { linkedViewId }, content: [], children: [] }]) };
  const archiveOptions = { includeSubpages: false, createFolders: false, locale: 'ko' };
  const databaseOptions = { ...archiveOptions, databaseId: 'db', data, view };
  const documentOptions = { ...archiveOptions, page, loadLinkedView: async () => ({ data, view }) };
  const [csv, html, linkedCsv, linkedHtml, english] = await Promise.all([
    exportDatabase(databaseOptions),
    exportDatabase({ ...databaseOptions, format: 'html' }),
    exportDocument(documentOptions),
    exportDocument({ ...documentOptions, format: 'html' }),
    exportDatabase({ ...databaseOptions, locale: 'en' }),
  ]);
  const csvText = '\uFEFFTask,Date,Duration\r\nDuration sample,2026-12-07,3시간\r\nEmpty duration,,\r\n';
  assert.equal((await entries(csv.blob))['Tasks.csv'], csvText);
  assert.equal((await entries(linkedCsv.blob))['Tasks.csv'], csvText);
  assert.equal((await entries(english.blob))['Tasks.csv'], csvText.replace('3시간', '3 hours'));
  for (const [result, file] of [[html, 'Tasks.html'], [linkedHtml, 'Report.html']] as const) {
    const contents = (await entries(result.blob))[file];
    assert.match(contents, /<td>Duration sample<\/td><td>2026-12-07<\/td><td>3시간<\/td>/);
    assert.match(contents, /<td>Empty duration<\/td><td><\/td><td><\/td>/);
    assert.doesNotMatch(contents, /2026-12-07T|Excluded/);
  }
  assert.equal(data.computed.example.duration, range);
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

test('HTML archive navigates exported pages offline and renders only authorized, escaped database content', async () => {
  const title = { id: 'title', type: 'title', name: '이름' };
  const data = normalizeDatabase({ title: '자료', schema: { properties: [title] }, rows: [
    { id: 'row', pageId: 'note', cells: { title: '자료' } },
    { id: 'lazy', cells: { title: '자료' } },
    { id: 'bad', pageId: 'moved', cells: { title: '허용된 표 값' } },
  ] });
  const nested = normalizeDatabase({ title: '연결된 자료', schema: { properties: [title] }, rows: [{ id: 'entry', cells: { title: '안쪽 행' } }] });
  const inline = normalizeDatabase({ title: '인라인 보기', schema: { properties: [title] }, rows: [{ id: 'entry', cells: { title: '표 안의 <값>' } }] });
  const [inlineId, fullId, deniedId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const text = (value: string, styles = {}) => ({ type: 'text', text: value, styles });
  const body = JSON.stringify([
    { id: 'rich', type: 'paragraph', props: {}, children: [], content: [
      text('Literal <script> & "quoted"', { bold: true }), text(' Unsafe URL', { link: 'javascript:alert(1)' }),
      text(' Local note', { link: '/child#heading' }), text(' Missing target', { link: '/private' }),
      text(' External URL', { link: 'https://example.test/?a=1&b=2' }),
    ] },
    { id: 'tasks', type: 'checkListItem', props: { checked: true }, content: [text('Checked task')], children: [
      { id: 'nested_list', type: 'bulletListItem', props: {}, content: [text('Inner list')], children: [] },
    ] },
    { id: 'quote', type: 'quote', props: {}, content: [text('A quotation')], children: [] },
    { id: 'linked_inline', type: 'linkedDatabase', props: { linkedViewId: inlineId }, content: [], children: [] },
    { id: 'linked_full', type: 'linkedDatabase', props: { linkedViewId: fullId, linkedDisplay: 'page' }, content: [], children: [] },
    { id: 'linked_private', type: 'linkedDatabase', props: { linkedViewId: deniedId }, content: [], children: [] },
  ]);
  const childBody = JSON.stringify([{ id: 'heading', type: 'heading', props: { level: 1 },
    content: [text('원래 하위 문서')], children: [] }]);
  const pages: DatabaseExportPage[] = [
    { id: 'note', title: '자료', type: 'doc', parentId: 'source', content: body,
      childIds: ['child', 'nested_db', 'outside'] },
    { id: 'child', title: '하위 #', type: 'doc', parentId: 'note', content: childBody },
    { id: 'nested_db', title: '연결된 자료', type: 'database', parentId: 'note', content: '', database: { data: nested, view: nested.views[0] } },
    { id: 'outside', title: 'Out of scope', type: 'doc', parentId: 'different', content: 'Foreign archive body' },
    { id: 'moved', title: 'Moved', type: 'doc', parentId: 'different', content: 'Foreign row body' },
  ];
  const requests: Array<[string, string]> = [];
  const options = { data, view: data.views[0], databaseId: 'source', locale: 'ko', format: 'html' as const,
    includeSubpages: true, createFolders: true,
    loadPage: async (id: string) => pages.find((page) => page.id === id) ?? null,
    loadLinkedView: async (id: string, link: string) => {
      requests.push([id, link]);
      return link === inlineId ? { data: inline, view: inline.views[0] }
        : link === fullId ? { data: nested, view: nested.views[0], sourceId: 'nested_db' } : null;
    },
  };
  const files = await entries((await exportDatabase(options)).blob);
  assert.deepEqual(Object.keys(files), ['자료.html', '자료/자료.html', '자료/자료/하위 #.html',
    '자료/자료/연결된 자료.html', '자료/자료/연결된 자료/안쪽 행.html', '자료/자료 (2).html']);
  assert.deepEqual(requests, [[ 'note', inlineId ], ['note', fullId], ['note', deniedId]]);
  const rootPage = files['자료.html'];
  assert.ok(rootPage.includes('<html lang="ko">') && rootPage.includes('<meta charset="utf-8">'));
  assert.ok(rootPage.includes(`<a href="${encodeURIComponent('자료')}/${encodeURIComponent('자료 (2).html')}"`));
  assert.ok(rootPage.includes('<td>허용된 표 값</td>'));
  const row = files['자료/자료.html'];
  assert.ok(row.includes(`<nav><a href="../${encodeURIComponent('자료.html')}"`));
  assert.ok(row.includes(`<a href="${encodeURIComponent('자료')}/${encodeURIComponent('하위 #.html')}#heading"`));
  assert.ok(row.includes(`<a href="${encodeURIComponent('자료')}/${encodeURIComponent('연결된 자료.html')}"`));
  assert.ok(row.includes('<strong>Literal &lt;script&gt; &amp; &quot;quoted&quot;</strong>'));
  assert.ok(row.includes('<input type="checkbox" disabled checked> Checked task') && row.includes('<ul><li id="nested_list">Inner list</li></ul>'));
  assert.ok(row.includes('<blockquote id="quote"><p>A quotation</p></blockquote>'));
  assert.ok(row.includes('https://example.test/?a=1&amp;b=2') && row.includes('<td>표 안의 &lt;값&gt;</td>'));
  assert.doesNotMatch(row, /<script|javascript:|href="\/private|Foreign|안쪽 행/);
  const flat = await entries((await exportDatabase({ ...options, createFolders: false })).blob);
  assert.ok(flat['자료.html'].includes(`href="${encodeURIComponent('자료 (2).html')}"`));
  assert.ok(flat['자료 (2).html'].includes(`href="${encodeURIComponent('하위 #.html')}#heading"`));
  assert.ok(flat['하위 #.html'].includes(`href="${encodeURIComponent('자료 (2).html')}"`));
});

test('HTML bundles each authorized upload once and excludes file values when requested', async () => {
  const upload = '/uploads/photo_hash.png', external = 'https://example.test/image.png';
  const data = normalizeDatabase({ title: 'Pictures', schema: { properties: [
    { id: 'title', type: 'title', name: 'Name' }, { id: 'files', type: 'file', name: 'Files' },
  ] }, rows: [
    { id: 'one', cells: { title: 'First', files: [upload, external] } },
    { id: 'two', cells: { title: 'Second', files: [upload] } },
  ] });
  const calls: string[] = [];
  const options = { data, view: data.views[0], databaseId: 'source', format: 'html' as const, includeSubpages: true, createFolders: true,
    loadAsset: async (url: string) => {
      calls.push(url);
      return { name: '../사진.png', bytes: new Uint8Array([1, 2, 3]) };
    },
  };
  const files = await entries((await exportDatabase(options)).blob);
  assert.deepEqual(calls, [upload]);
  assert.equal(files['assets/_사진.png'], '\u0001\u0002\u0003');
  const localPath = `assets/${encodeURIComponent('_사진.png')}`;
  assert.ok(files['Pictures.html'].includes(`href="${localPath}"`));
  assert.ok(files['Pictures/First.html'].includes(`href="../${localPath}"`));
  assert.ok(files['Pictures.html'].includes(`href="${external}"`));
  const excluded = await entries((await exportDatabase({ ...options, includeFiles: false })).blob);
  assert.deepEqual(Object.keys(excluded), ['Pictures.html', 'Pictures/First.html', 'Pictures/Second.html']);
  for (const content of Object.values(excluded)) assert.doesNotMatch(content, /photo_hash|example\.test|assets\//);
  assert.deepEqual(calls, [upload]);
});

test('HTML comments preserve complete scoped threads, current block links, and escaped saved excerpts', async () => {
  const data = normalizeDatabase({ title: '업무', schema: { properties: [
    { id: 'title', type: 'title', name: 'Name' },
    { id: 'score', type: 'number', name: '점수' },
    { id: 'secret', type: 'text', name: '숨긴 속성' },
    { id: 'files', type: 'file', name: 'Attachments' },
  ] }, rows: [
    { id: 'row', pageId: 'note', cells: { title: '내보낸 행', score: 3, secret: 'Hidden cell', files: ['/uploads/image.png'] } },
    { id: 'lazy', cells: { title: '열지 않은 행', score: 1 } },
    { id: 'filtered', pageId: 'filtered_doc', cells: { title: 'Filtered row', score: -1 } },
  ], views: [{ id: 'default', name: 'View', type: 'table', hiddenProperties: ['secret'],
    filters: [{ id: 'filter', propertyId: 'score', operator: 'gte', value: 0 }],
  }] });
  const nested = normalizeDatabase({ title: '중첩 표', schema: data.schema, rows: [] });
  const linkId = crypto.randomUUID();
  const text = (value: string) => ({ type: 'text', text: value, styles: {} });
  const content = JSON.stringify([
    { id: 'selected', type: 'paragraph', props: {}, content: [text('Changed after annotation')], children: [] },
    { id: 'quilt-export-property-2', type: 'paragraph', props: {}, content: [text('Colliding block anchor')], children: [] },
    { id: 'linked', type: 'linkedDatabase', props: { linkedViewId: linkId }, content: [], children: [] },
  ]);
  const pages: DatabaseExportPage[] = [
    { id: 'note', title: 'Note', parentId: 'source', type: 'doc', content, childIds: ['child', 'nested'] },
    { id: 'child', title: 'Appendix', parentId: 'note', type: 'doc', content: 'Nested page body' },
    { id: 'nested', title: '중첩 표', parentId: 'note', type: 'database', content: '', database: { data: nested, view: nested.views[0] } },
  ];
  const stamp = Date.parse('2026-12-05T03:14:00.000Z');
  const comment = (id: string, text: string, fields: Partial<Comment> = {}): Comment => ({
    id, text, parentId: null, authorName: '<Author>', authorId: 'opaque_author_id', createdAt: stamp, resolved: false,
    reactions: [], ...fields,
  });
  const quote = 'Saved <selected> text';
  const discussions: Record<string, Comment[]> = {
    source: [comment('root', 'Database discussion'), comment('done', 'Resolved database discussion', { resolved: true })],
    note: [
      comment('text', 'Selected discussion', { blockId: 'selected', resolved: true, textAnchor: {
        ranges: [{ blockId: 'selected', start: 0, end: quote.length, quote }],
      } }),
      comment('reply', 'First reply\nNew line', { parentId: 'text', createdAt: stamp + 1000, editedAt: stamp + 2000 }),
      comment('legacy', 'Nested reply', { parentId: 'reply', createdAt: stamp + 2000 }),
      comment('score_thread', 'Visible field thread', { propertyId: 'score' }),
      comment('private_thread', 'Hidden field thread', { propertyId: 'secret' }),
      comment('private_reply', 'Hidden field reply', { parentId: 'private_thread' }),
      comment('file_thread', 'Visible attachment discussion', { propertyId: 'files' }),
      comment('gone', 'Deleted block discussion', { blockId: 'deleted', textAnchor: {
        ranges: [{ blockId: 'deleted', start: 1, end: 4, quote: 'Old' }],
      } }),
    ],
    child: [comment('nested_note', 'Owned by nested document')],
    nested: [comment('nested_database', 'Owned by nested database')],
  };
  const called: string[] = [];
  const options = { data, view: data.views[0], databaseId: 'source', format: 'html' as const, locale: 'ko', includeSubpages: true,
    createFolders: true, includeFiles: false, commentLabels: { title: '내보낸 댓글', block: '본문으로 이동' },
    loadPage: async (id: string) => pages.find((page) => page.id === id) ?? null,
    loadLinkedView: async () => ({ data: nested, view: nested.views[0], sourceId: 'unrelated_link_source' }),
    loadComments: async (id: string) => { called.push(id); return discussions[id] ?? []; },
  };
  const files = await entries((await exportDatabase(options)).blob);
  assert.deepEqual(called.sort(), ['child', 'nested', 'note', 'source']);
  const database = files['업무.html'];
  assert.ok(database.includes('<h2>내보낸 댓글</h2>') && database.includes('Resolved database discussion'));
  assert.match(database, /data-export-comment-group="page".*data-export-comment-group="page-resolved"/s);
  const note = files['업무/내보낸 행.html'];
  assert.match(note, /data-export-comment-group="inline".*data-export-comment-group="inline-resolved"/s);
  assert.ok(note.includes('<a data-export-comment-context href="#selected">본문으로 이동</a>'));
  assert.ok(note.includes('<dt id="quilt-export-property-2-property">점수</dt>'));
  assert.ok(note.includes('href="#quilt-export-property-2-property">점수</a>'));
  assert.ok(note.includes('Saved &lt;selected&gt; text') && note.includes('Deleted block discussion'));
  assert.ok(note.includes('First reply<br>New line') && note.includes('Nested reply') && note.includes('&lt;Author&gt;'));
  assert.ok(note.includes('datetime="2026-12-05T03:14:00.000Z"'));
  assert.ok(note.includes('<span data-export-comment-context>Attachments</span>') && note.includes('Visible attachment discussion'));
  assert.doesNotMatch(note, /href="#deleted|opaque_author_id|\/uploads\/image\.png|Hidden field|Hidden cell/);
  assert.doesNotMatch(note.slice(note.indexOf('<section data-export-comments')), /숨긴 속성/);
  assert.ok(files['업무/내보낸 행/Appendix.html'].includes('Owned by nested document'));
  assert.ok(files['업무/내보낸 행/중첩 표.html'].includes('Owned by nested database'));
  assert.doesNotMatch(files['업무/열지 않은 행.html'], /data-export-comments/);

  const markdown = await entries((await exportDatabase({ ...options, format: 'markdown' })).blob);
  assert.doesNotMatch(markdown['업무/내보낸 행.md'], /Selected discussion|내보낸 댓글/);
  const without = await entries((await exportDatabase({ ...options, loadComments: undefined })).blob);
  assert.doesNotMatch(without['업무.html'], /data-export-comments/);
  assert.doesNotMatch(without['업무/내보낸 행.html'], /data-export-comments|quilt-export-property-2-property/);
  assert.equal(called.length, 4);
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
