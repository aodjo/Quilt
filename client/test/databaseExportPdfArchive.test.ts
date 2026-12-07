import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream } from 'pdf-lib';
import { normalizeDatabase } from '../../worker/src/lib/database';
import type { DatabaseExportPage } from '../src/lib/databaseExport';
import { exportDatabasePdfArchive, exportDocumentPdf } from '../src/lib/databaseExportPdfArchive';

function parseStream(value: unknown) {
  assert.ok(value instanceof PDFRawStream);
  return new TextDecoder().decode(decodePDFRawStream(value).decode());
}

function documentText(document: PDFDocument) {
  return document.getPages().map((page) => {
    const fonts = page.node.Resources()?.lookup(PDFName.Font, PDFDict);
    assert.ok(fonts);
    const font = fonts.lookup(fonts.keys()[0], PDFDict);
    const cmap = parseStream(font.lookup(PDFName.of('ToUnicode')));
    const glyphs = new Map([...cmap.matchAll(/^<([\da-f]+)> <([\da-f]+)>$/gmi)].map((match) =>
      [match[1].toLowerCase(), Buffer.from(match[2], 'hex').swap16().toString('utf16le')]));
    const contents = page.node.Contents();
    assert.ok(contents instanceof PDFArray);
    const stream = parseStream(document.context.lookup(contents.get(0)));
    return [...stream.matchAll(/<([\da-f]+)> Tj/gi)].map((match) =>
      (match[1].toLowerCase().match(/.{4}/g) ?? []).map((id) => glyphs.get(id) ?? '').join('')).join('\n');
  }).join('\n');
}

function linkValues(document: PDFDocument, type: 'GoToR' | 'URI') {
  return document.getPages().flatMap((page) => page.node.Annots()?.asArray().flatMap((reference) => {
    const annotation = document.context.lookup(reference, PDFDict);
    const action = annotation.lookup(PDFName.of('A'), PDFDict);
    if (action.lookup(PDFName.of('S'), PDFName).toString() !== `/${type}`) return [];
    return [type === 'GoToR'
      ? action.lookup(PDFName.of('F'), PDFDict).lookup(PDFName.of('UF'), PDFHexString).decodeText()
      : action.lookup(PDFName.of('URI'), PDFHexString).decodeText()];
  }) ?? []);
}

test('PDF ZIP uses real scoped descendants with offline file, relative navigation, lean fonts, and flat opt-out', async () => {
  const data = normalizeDatabase({
    title: '한글 자료',
    schema: { properties: [
      { id: 'title', type: 'title', name: '제목' },
      { id: 'memo', type: 'text', name: '보이는 열' },
      { id: 'related', type: 'relation', name: '관계', relation: { databaseId: 'nested-db' } },
      { id: 'duration', type: 'rollup', name: '기간',
        rollup: { relationPropertyId: 'related', propertyId: 'date', aggregation: 'date_range' } },
      { id: 'secret', type: 'text', name: '숨긴 열' },
      { id: 'file', type: 'file', name: '첨부' },
      { id: 'hidden-file', type: 'file', name: '숨긴 파일' },
    ] },
    rows: [
      { id: 'row', pageId: 'note', cells: { title: '같은 항목', memo: '참고 메모', secret: '비공개 내용', file: ['/uploads/my-image.png'],
        'hidden-file': ['/uploads/hidden.png'] } },
      { id: 'lazy', cells: { title: '같은 항목', memo: '아직 열지 않은 항목' } },
      { id: 'moved', pageId: 'foreign', cells: { title: '이동한 항목' } },
      { id: 'filtered', pageId: 'private', cells: { title: '필터된 항목', file: ['/uploads/filtered.jpg'] } },
    ],
  });
  data.computed = { row: { duration: '2026-12-07T09:00:00+09:00/2026-12-07T12:00:00+09:00' } };
  const linkedViewId = '168b02f4-17df-499c-88ca-77d36afbc928';
  const schema = { properties: [{ id: 'title', type: 'title', name: '제목' }] };
  const nested = normalizeDatabase({ title: '중첩 표', schema, rows: [{ id: 'nested', cells: { title: '하위 행 하나' } }] });
  const linked = normalizeDatabase({ title: '연결 보기', schema: { properties: [
    ...schema.properties, { id: 'file', type: 'file', name: '참조' },
    ...data.schema.properties.filter(({ id }) => id === 'related' || id === 'duration'),
  ] }, rows: [{ id: 'linked', cells: { title: '연결된 표의 행', file: ['/uploads/linked.gif'] } }] });
  linked.computed = { linked: { duration: '2026-12-05/2026-12-07' } };
  const block = (id: string, type: string, text: string, props = {}) => ({
    id, type, content: text ? [{ type: 'text', text, styles: {} }] : [], props, children: [],
  });
  const textRun = (text: string, link?: string) => ({ type: 'text', text, styles: link ? { link } : {} });
  const pages = new Map<string, DatabaseExportPage>([
    ['note', { id: 'note', title: '같은 항목', type: 'doc', parentId: 'host', childIds: ['child', 'nested-db', 'foreign'],
      content: JSON.stringify([
        block('heading', 'heading', '본문 제목', { level: 2 }),
        block('body', 'paragraph', '원래 본문에 적힌 실제 문장'),
        block('task', 'checkListItem', '완료 항목', { checked: true }),
        block('code', 'codeBlock', 'const code = 1;\n    console.log(code);', { language: 'js' }),
        block('linked', 'linkedDatabase', '', { linkedViewId }),
        { ...block('authored', 'bulletListItem', ''), content: [
          textRun('호칭 '), textRun('같은 표기', 'https://example.org/first'), textRun(' / '),
          textRun('같은 표기', 'https://example.org/second'), textRun(' / '),
          textRun('길게 이어지는 한글 링크 '.repeat(21).trim(), 'https://example.org/wrapped'), textRun(' / '),
          textRun('업로드 이름', '/uploads/inline.webp'),
          textRun(' / '), textRun('접근 불가', '/uploads/denied.jpg'),
        ] },
      ]) }],
    ['child', { id: 'child', title: '중첩 문서', type: 'doc', parentId: 'note', content: JSON.stringify([
      block('nested-text', 'heading', '문서 본문'),
      block('nested-embed', 'urlEmbed', '포함한 파일', { url: '/uploads/my-image.png' }),
    ]) }],
    ['nested-db', { id: 'nested-db', title: '중첩 표', type: 'database', parentId: 'note', content: '',
      database: { data: nested, view: nested.views[0] } }],
    ['foreign', { id: 'foreign', title: '다른 부모', type: 'doc', parentId: 'elsewhere', content: '# 공개할 수 없는 본문' }],
  ]);
  const lookups: string[] = [], linkedLookups: string[][] = [], requestedImages: string[] = [];
  const originals = new Map([
    ['my-image.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFOsAAAAASUVORK5CYII=', 'base64')],
    ['inline.webp', Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')],
    ['linked.gif', Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')],
  ]);
  let fontLoads = 0;
  const view = { ...data.views[0], hiddenProperties: ['secret', 'hidden-file', 'related'],
    filters: [{ id: 'exclude', propertyId: 'title', operator: 'not_equals' as const, value: '필터된 항목' }] };
  const options = {
    data, view, origin: 'https://quilt.example', databaseId: 'host', locale: 'ko', createFolders: true,
    loadPage: async (id: string) => { lookups.push(id); return pages.get(id) ?? null; },
    loadFont: async () => { fontLoads++; return readFile(new URL('../public/fonts/quilt-noto-sans-kr-regular.ttf', import.meta.url)); },
    loadLinkedView: async (pageId: string, id: string) => {
      linkedLookups.push([pageId, id]);
      return { data: linked, view: linked.views[0] };
    },
    loadAsset: async (url: string) => {
      requestedImages.push(url);
      const name = url.slice('/uploads/'.length);
      const bytes = originals.get(name);
      return bytes ? { name, bytes } : null;
    },
  };
  const result = await exportDatabasePdfArchive(options);
  assert.equal(result.filename, '한글 자료.zip');
  assert.equal(result.blob.type, 'application/zip');
  assert.equal(fontLoads, 1);
  assert.deepEqual(linkedLookups, [['note', linkedViewId]]);
  const expectedUploads = ['/uploads/denied.jpg', '/uploads/inline.webp', '/uploads/linked.gif', '/uploads/my-image.png'];
  assert.deepEqual([...requestedImages].sort(), expectedUploads);
  assert.deepEqual(new Set(lookups), new Set(['note', 'child', 'nested-db', 'foreign']));
  assert.ok(result.blob.size < 1_000_000, 'Embedded fonts should keep a multi-PDF archive small');
  const files = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(files), [
    '한글 자료.pdf', '한글 자료/같은 항목.pdf', '한글 자료/같은 항목/중첩 문서.pdf', '한글 자료/같은 항목/중첩 표.pdf',
    '한글 자료/같은 항목/중첩 표/하위 행 하나.pdf', '한글 자료/같은 항목 (2).pdf',
    'assets/my-image.png', 'assets/linked.gif', 'assets/inline.webp',
  ]);
  for (const [name, bytes] of originals) assert.deepEqual(files[`assets/${name}`], new Uint8Array(bytes));
  const root = await PDFDocument.load(files['한글 자료.pdf']);
  assert.match(documentText(root), /참고 메모/);
  assert.match(documentText(root), /3시간/);
  assert.doesNotMatch(documentText(root), /비공개 내용|숨긴 열|필터된 항목|2026-12-07T/);
  assert.deepEqual(linkValues(root, 'GoToR'), ['한글 자료/같은 항목.pdf', '한글 자료/같은 항목 (2).pdf']);
  const row = await PDFDocument.load(files['한글 자료/같은 항목.pdf']);
  assert.match(documentText(row), /본문 제목.*참고 메모|참고 메모.*본문 제목/s);
  assert.match(documentText(row), /원래 본문에 적힌 실제 문장.*완료 항목.* {4}console\.log\(code\);.*연결된 표의 행/s);
  assert.match(documentText(row), /기간: 3시간/);
  assert.match(documentText(row), /연결된 표의 행.*2일/);
  assert.doesNotMatch(documentText(row), /비공개 내용|공개할 수 없는 본문|2026-12-0[57]/);
  assert.deepEqual(linkValues(row, 'GoToR'), ['../한글 자료.pdf', '같은 항목/중첩 문서.pdf', '같은 항목/중첩 표.pdf']);
  const links = linkValues(row, 'URI');
  assert.deepEqual(links.slice(0, 3), ['https://quilt.example/uploads/my-image.png', 'https://example.org/first', 'https://example.org/second']);
  assert.ok(links.filter((url) => url === 'https://example.org/wrapped').length > 1);
  assert.ok(links.includes('https://quilt.example/uploads/inline.webp'));
  assert.ok(row.getPage(0).node.Resources()?.has(PDFName.XObject), 'A readable image should be embedded in the row PDF');
  const lazy = await PDFDocument.load(files['한글 자료/같은 항목 (2).pdf']);
  assert.match(documentText(lazy), /아직 열지 않은 항목/);
  const nestedDb = await PDFDocument.load(files['한글 자료/같은 항목/중첩 표.pdf']);
  assert.match(documentText(nestedDb), /하위 행 하나/);

  const flatArchive = await exportDatabasePdfArchive({ ...options, createFolders: false, includeFiles: false });
  const flat = unzipSync(new Uint8Array(await flatArchive.blob.arrayBuffer()));
  assert.ok(Object.keys(flat).every((path) => !path.includes('/')));
  const flatRow = await PDFDocument.load(flat['같은 항목.pdf']);
  assert.deepEqual(linkValues(flatRow, 'GoToR'), ['한글 자료.pdf', '중첩 문서.pdf', '중첩 표.pdf']);
  assert.doesNotMatch(documentText(flatRow), /my-image/);
  assert.match(documentText(flatRow), /업로드 이름/);
  assert.ok(linkValues(flatRow, 'URI').every((url) => url.startsWith('https://example.org/')));
  assert.ok(Object.keys(flat).every((name) => name.endsWith('.pdf')));
  assert.deepEqual([...requestedImages].sort(), expectedUploads);

  const flatWithFiles = await exportDatabasePdfArchive({ ...options, createFolders: false });
  const flatEntries = unzipSync(new Uint8Array(await flatWithFiles.blob.arrayBuffer()));
  assert.ok(Object.keys(flatEntries).every((path) => !path.includes('/')));
  for (const [name, bytes] of originals) assert.deepEqual(flatEntries[name], new Uint8Array(bytes));
});

test('ordinary document PDF respects the root title/body, permission-scoped mixed descendants, and linked saved views', async () => {
  const attachment = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFOsAAAAASUVORK5CYII=', 'base64');
  const linkedId = '172a52ea-a891-4ea6-96bf-2a27254ad7ab';
  const encodeBlock = (id: string, type: string, text: string, props = {}) => ({
    id, type, props, children: [], content: text ? [{ type: 'text', text, styles: {} }] : [],
  });
  const page: DatabaseExportPage = {
    id: 'root', type: 'doc', title: '../문서/제목', parentId: 'no-exported-parent',
    childIds: ['note', 'db', 'encrypted', 'moved', 'stale-id'],
    content: JSON.stringify([
      encodeBlock('title', 'heading', '실제 문서 똠 힣', { level: 1 }),
      encodeBlock('list', 'bulletListItem', '본문을 함께 내보냅니다'),
      encodeBlock('preview', 'urlEmbed', '본문 첨부', { url: '/uploads/report.png' }),
      encodeBlock('view', 'linkedDatabase', '', { linkedViewId: linkedId, linkedDisplay: 'page' }),
    ]),
  };
  const nested = normalizeDatabase({
    title: '작업 데이터',
    schema: { properties: [{ id: 'title', type: 'title', name: '제목' }] },
    rows: [
      { id: 'materialized', pageId: 'item-page', cells: { title: '열어 본 행' } },
      { id: 'lazy', cells: { title: '열지 않은 행' } },
      { id: 'excluded', pageId: 'filtered', cells: { title: '제외된 행' } },
    ],
    views: [{ id: 'view', type: 'table', name: '정리된 보기', filters: [
      { id: 'omit', propertyId: 'title', operator: 'not_equals', value: '제외된 행' },
    ] }],
  });
  const docs = new Map<string, DatabaseExportPage & { wrappedKey?: string }>([
    ['note', { id: 'note', type: 'doc', title: '하위 문서', content: '# 하위 문서 실제 내용', parentId: 'root' }],
    ['db', { id: 'db', type: 'database', title: '작업 데이터', content: '', parentId: 'root',
      database: { data: nested, view: nested.views[0] } }],
    ['item-page', { id: 'item-page', type: 'doc', title: '열어 본 행', content: '# 행의 본문', parentId: 'db' }],
    ['encrypted', { id: 'encrypted', type: 'doc', title: '금고', content: 'ciphertext', wrappedKey: 'protected', parentId: 'root' }],
    ['moved', { id: 'moved', type: 'doc', title: '이동', content: '# 상관없는 내용', parentId: 'different-root' }],
    ['stale-id', { id: 'wrong-id', type: 'doc', title: '새 페이지', content: '# 다른 페이지', parentId: 'root' }],
  ]);
  const childLookups: string[] = [], linkLookups: string[][] = [], assetLookups: string[] = [];
  const options = {
    page, locale: 'ko', origin: 'https://quilt.example', createFolders: true,
    loadFont: async () => readFile(new URL('../public/fonts/quilt-noto-sans-kr-regular.ttf', import.meta.url)),
    loadPage: async (id: string) => { childLookups.push(id); return docs.get(id) ?? null; },
    loadAsset: async (url: string) => { assetLookups.push(url); return { name: 'report.png', bytes: attachment }; },
    loadLinkedView: async (host: string, id: string) => {
      linkLookups.push([host, id]);
      return { data: nested, view: nested.views[0], sourceId: 'db' };
    },
  };

  const single = await exportDocumentPdf(options);
  assert.equal(single.filename, '_문서_제목.pdf');
  assert.equal(single.blob.type, 'application/pdf');
  assert.deepEqual(childLookups, []);
  const root = await PDFDocument.load(await single.blob.arrayBuffer());
  assert.equal(root.getTitle(), page.title);
  assert.match(documentText(root), /실제 문서 똠 힣.*본문을 함께 내보냅니다.*본문 첨부.*작업 데이터/s);
  assert.match(documentText(root), /열어 본 행.*열지 않은 행/s);
  assert.doesNotMatch(documentText(root), /하위 문서 실제 내용|행의 본문|제외된 행/);
  assert.deepEqual(linkValues(root, 'GoToR'), []);
  assert.ok(root.getPage(0).node.Resources()?.has(PDFName.XObject), 'The loaded attachment should render in the single PDF');

  const result = await exportDocumentPdf({ ...options, includeSubpages: true });
  assert.equal(result.filename, '_문서_제목.zip');
  assert.equal(result.blob.type, 'application/zip');
  assert.deepEqual(childLookups, ['note', 'db', 'item-page', 'encrypted', 'moved', 'stale-id']);
  assert.deepEqual(linkLookups, [['root', linkedId], ['root', linkedId]]);
  assert.deepEqual(assetLookups, ['/uploads/report.png', '/uploads/report.png']);
  const files = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(files), [
    '_문서_제목.pdf', '_문서_제목/하위 문서.pdf', '_문서_제목/작업 데이터.pdf', '_문서_제목/작업 데이터/열어 본 행.pdf',
    '_문서_제목/작업 데이터/열지 않은 행.pdf', 'assets/report.png',
  ]);
  assert.deepEqual(files['assets/report.png'], new Uint8Array(attachment));
  const archived = await PDFDocument.load(files['_문서_제목.pdf']);
  assert.deepEqual(linkValues(archived, 'GoToR'), [
    '_문서_제목/작업 데이터.pdf', '_문서_제목/하위 문서.pdf', '_문서_제목/작업 데이터.pdf',
  ]);
  assert.doesNotMatch(documentText(archived), /열어 본 행|열지 않은 행|ciphertext/);
  assert.match(documentText(await PDFDocument.load(files['_문서_제목/작업 데이터/열어 본 행.pdf'])), /행의 본문/);
  assert.deepEqual(linkValues(await PDFDocument.load(files['_문서_제목/하위 문서.pdf']), 'GoToR'), ['../_문서_제목.pdf']);
  await assert.rejects(exportDocumentPdf({
    ...options, page: { ...page, wrappedKey: 'protected' }, loadFont: async () => assert.fail('Encrypted root must be rejected before loading assets'),
  }));
});
