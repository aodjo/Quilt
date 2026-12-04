import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream } from 'pdf-lib';
import { normalizeDatabase } from '../../worker/src/lib/database';
import type { DatabaseExportPage } from '../src/lib/databaseExport';
import { exportDatabasePdfArchive } from '../src/lib/databaseExportPdfArchive';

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
  const linkedViewId = '168b02f4-17df-499c-88ca-77d36afbc928';
  const schema = { properties: [{ id: 'title', type: 'title', name: '제목' }] };
  const nested = normalizeDatabase({ title: '중첩 표', schema, rows: [{ id: 'nested', cells: { title: '하위 행 하나' } }] });
  const linked = normalizeDatabase({ title: '연결 보기', schema: { properties: [...schema.properties, { id: 'file', type: 'file', name: '참조' }] },
    rows: [{ id: 'linked', cells: { title: '연결된 표의 행', file: ['/uploads/linked.gif'] } }] });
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
  const view = { ...data.views[0], hiddenProperties: ['secret', 'hidden-file'],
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
  assert.doesNotMatch(documentText(root), /비공개 내용|숨긴 열|필터된 항목/);
  assert.deepEqual(linkValues(root, 'GoToR'), ['한글 자료/같은 항목.pdf', '한글 자료/같은 항목 (2).pdf']);
  const row = await PDFDocument.load(files['한글 자료/같은 항목.pdf']);
  assert.match(documentText(row), /본문 제목.*참고 메모|참고 메모.*본문 제목/s);
  assert.match(documentText(row), /원래 본문에 적힌 실제 문장.*완료 항목.* {4}console\.log\(code\);.*연결된 표의 행/s);
  assert.doesNotMatch(documentText(row), /비공개 내용|공개할 수 없는 본문/);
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
