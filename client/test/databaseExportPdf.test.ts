import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import fontkit from '@pdf-lib/fontkit';
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PageSizes } from 'pdf-lib';
import { normalizeDatabase } from '../../worker/src/lib/database';
import { exportDatabasePdf } from '../src/lib/databaseExportPdf';

const font = new URL('../public/fonts/quilt-noto-sans-kr-regular.ttf', import.meta.url);
const loadFont = () => readFile(font);
const mixedText = '검증 작업 office first';

function fixture(rowCount: number) {
  return normalizeDatabase({
    title: '../팀/업무',
    schema: { properties: [
      { id: 'title', type: 'title', name: '제목' },
      { id: 'notes', type: 'text', name: '메모' },
      { id: 'attachments', type: 'file', name: '파일' },
    ] },
    rows: Array.from({ length: rowCount }, (_, index) => ({
      id: `row-${index}`, cells: { title: `업무 ${index + 1}`, notes: mixedText,
        ...(index === 0 ? { attachments: ['/uploads/demo.png', 'https://example.org/업무'] } : {}) },
    })),
  });
}

async function reopen(blob: Blob) {
  assert.equal(blob.type, 'application/pdf');
  const bytes = await blob.arrayBuffer();
  assert.equal(Buffer.from(bytes, 0, 5).toString(), '%PDF-');
  return PDFDocument.load(bytes);
}

function hyperlinks(pdf: PDFDocument) {
  return pdf.getPages().flatMap((page) => {
    const annotations = page.node.Annots();
    if (!(annotations instanceof PDFArray)) return [];
    return annotations.asArray().map((reference) => {
      const annotation = pdf.context.lookup(reference, PDFDict);
      const action = annotation.lookup(PDFName.of('A'), PDFDict);
      return action.lookup(PDFName.of('URI'), PDFHexString).decodeText();
    });
  });
}

test('PDF keeps approved file links, paper size and repeated pages for a real Korean table', async () => {
  const data = fixture(74);
  const rendered = await exportDatabasePdf({
    data, view: data.views[0], locale: 'ko', pageSize: 'a4', origin: 'https://quilt.example', loadFont,
  });
  assert.equal(rendered.filename, '_팀_업무.pdf');
  const pdf = await reopen(rendered.blob);
  assert.equal(pdf.getTitle(), data.title);
  assert.equal(pdf.getPageCount(), 3);
  for (const page of pdf.getPages()) {
    assert.equal(page.getWidth(), PageSizes.A4[0]);
    assert.equal(page.getHeight(), PageSizes.A4[1]);
    assert.ok(page.node.Resources()?.has(PDFName.Font));
  }
  const embeddedFont = fontkit.create(await loadFont());
  const nominalCodes = embeddedFont.glyphsForString(mixedText)
    .map(({ id }) => id.toString(16).padStart(4, '0')).join('');
  const contents = pdf.getPage(0).node.Contents();
  assert.ok(contents instanceof PDFArray);
  const stream = pdf.context.lookup(contents.get(0));
  assert.ok(stream instanceof PDFRawStream);
  const operators = new TextDecoder().decode(decodePDFRawStream(stream).decode());
  assert.ok(operators.toLowerCase().includes(`<${nominalCodes}> tj`), 'Rendered CIDs have explicit cmap widths');
  assert.deepEqual([...new Set(hyperlinks(pdf))].sort(), [
    'https://example.org/%EC%97%85%EB%AC%B4', 'https://quilt.example/uploads/demo.png',
  ]);
});

test('PDF honors the requested view and No files, defaults to Letter in en-US, and validates scale', async () => {
  const data = fixture(52);
  const view = {
    ...data.views[0],
    filters: [{ id: 'first', propertyId: 'title', operator: 'equals' as const, value: '업무 1' }],
  };
  const pdf = await reopen((await exportDatabasePdf({ data, view, locale: 'en-US', includeFiles: false, loadFont })).blob);
  assert.equal(pdf.getPageCount(), 1);
  assert.deepEqual([pdf.getPage(0).getWidth(), pdf.getPage(0).getHeight()], PageSizes.Letter);
  assert.deepEqual(hyperlinks(pdf), []);
  await assert.rejects(exportDatabasePdf({ data, view, scale: 10, loadFont: async () => assert.fail() }));
});
