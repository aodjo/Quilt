import fontkit from '@pdf-lib/fontkit';
import {
  PDFDocument, PDFHexString, PageSizes, rgb, type PDFFont, type PDFPage,
} from 'pdf-lib';
import type { DbProperty, DbRow } from '../../../worker/src/lib/database-types';
import {
  databaseExportSafeName, projectDatabaseExport, type DatabaseExportData, type DatabaseExportOptions,
} from './databaseExport';
import { externalFileHref } from './databaseExportHtml';
import { rowValue } from './databaseView';

const PAPER_SIZES = {
  a4: PageSizes.A4, a3: PageSizes.A3, letter: PageSizes.Letter, legal: PageSizes.Legal, tabloid: PageSizes.Tabloid,
};
const FONT_URL = '/fonts/quilt-noto-sans-kr-regular.ttf';
export const PDF_TEXT = rgb(0.13, 0.16, 0.22);
export const PDF_MUTED = rgb(0.31, 0.36, 0.42);
const GRID = rgb(0.81, 0.84, 0.88);
const HEADER = rgb(0.93, 0.95, 0.97);
const STRIPE = rgb(0.978, 0.983, 0.99);
export const PDF_LINK = rgb(0.09, 0.3, 0.61);

export type DatabaseExportPdfPageSize = keyof typeof PAPER_SIZES;

export interface DatabaseExportPdfOptions extends DatabaseExportData {
  titleFallback?: string;
  choices?: DatabaseExportOptions['choices'];
  locale?: string;
  pageSize?: DatabaseExportPdfPageSize;
  scale?: number;
  includeFiles?: boolean;
  origin?: string;
  loadFont?: (signal?: AbortSignal) => Promise<ArrayBuffer | Uint8Array>;
  signal?: AbortSignal;
}

interface Column {
  property: DbProperty;
  width: number;
  minimum: number;
  preferred: number;
}

export type DatabasePdfLink = { href: string } | { path: string };

interface Line {
  text: string;
  link?: DatabasePdfLink;
}

interface TableNavigation {
  parent?: { title: string; path: string };
  rows: ReadonlyMap<string, string>;
}

function columnBands(properties: DbProperty[], available: number, ratio: number, widths: Record<string, number>) {
  const columns = properties.map((property): Column => {
    const minimum = (property.type === 'title' ? 93 : 64) * ratio;
    const preferred = Math.max(minimum, Math.min(230 * ratio, (widths[property.id] || 160) * 0.75 * ratio));
    return { property, minimum, preferred, width: minimum };
  });
  const bands: Column[][] = [];
  const title = columns.find(({ property }) => property.type === 'title');
  let current: Column[] = [];
  let occupied = 0;
  for (const column of columns) {
    if (occupied + column.minimum > available && current.length) {
      bands.push(current);
      current = title && current.some(({ property }) => property === title.property) ? [{ ...title }] : [];
      occupied = current[0]?.minimum ?? 0;
    }
    current.push(column);
    occupied += column.minimum;
  }
  if (current.length) bands.push(current);

  for (const band of bands) {
    const spare = available - band.reduce((total, column) => total + column.minimum, 0);
    const combinedPreference = band.reduce((total, column) => total + column.preferred, 0);
    for (const column of band) column.width += spare * column.preferred / combinedPreference;
  }
  return bands;
}

export async function loadDatabasePdfFont(signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(FONT_URL, { signal });
  if (!response.ok) throw new Error();
  return response.arrayBuffer();
}

function textWrapper(font: PDFFont, locale?: string) {
  const supported = new Set(font.getCharacterSet());
  const replacement = supported.has(0xfffd) ? '\ufffd' : '?';
  const segmentWords = new Intl.Segmenter(locale, { granularity: 'word' });
  const segmentGraphemes = new Intl.Segmenter(locale, { granularity: 'grapheme' });
  const widthCache = new Map<string, number>();
  const measure = (value: string) => {
    const cached = widthCache.get(value);
    if (cached !== undefined) return cached;
    const width = font.widthOfTextAtSize(value, 1);
    if (widthCache.size < 2048) widthCache.set(value, width);
    return width;
  };
  const normalize = (raw: string) => Array.from(raw.normalize('NFC').replace(/\r\n?/g, '\n').replace(/\t/g, '    '), (character) => {
    if (character === '\n' || supported.has(character.codePointAt(0)!)) return character;
    return /[\p{Cc}\p{Cf}]/u.test(character) ? '' : replacement;
  }).join('');

  function positioned(raw: string, width: number, size: number, preserveIndent = false) {
    const max = (width - 0.5) / size;
    const lines: Array<{ text: string; start: number }> = [];
    let paragraphOffset = 0;
    for (const text of normalize(raw).split('\n')) {
      let line = '';
      let start = paragraphOffset;
      let used = 0;
      const next = () => {
        lines.push({ text: line.trimEnd(), start });
        line = '';
        used = 0;
      };
      const append = (part: string, offset: number) => {
        if (!preserveIndent && !line && !part.trim()) return;
        const amount = measure(part);
        if (line && used + amount > max) next();
        if (!preserveIndent && !line && !part.trim()) return;
        if (!line) start = paragraphOffset + offset;
        line += part;
        used += amount;
      };
      for (const { segment, index } of segmentWords.segment(text)) {
        if (measure(segment) <= max || !segment.trim()) append(segment, index);
        else for (const { segment: part, index: inside } of segmentGraphemes.segment(segment)) append(part, index + inside);
      }
      next();
      paragraphOffset += text.length + 1;
    }
    return lines;
  }

  function normalizedOffsets(raw: string, offsets: readonly number[]) {
    const mapped = new Map<number, number>();
    const positions = [...new Set(offsets)].sort((left, right) => left - right);
    if (!positions.length) return mapped;
    let offsetIndex = 0;
    let length = 0;
    for (const { segment, index } of segmentGraphemes.segment(raw)) {
      if (offsetIndex === positions.length) break;
      const end = index + segment.length;
      const normalizedLength = normalize(segment).length;
      while (offsetIndex < positions.length && positions[offsetIndex] < end) {
        const offset = positions[offsetIndex++];
        mapped.set(offset, length + Math.min(normalizedLength, normalize(segment.slice(0, offset - index)).length));
      }
      length += normalizedLength;
    }
    for (; offsetIndex < positions.length; offsetIndex++) mapped.set(positions[offsetIndex], length);
    return mapped;
  }

  return {
    wrap: (raw: string, width: number, size: number) => positioned(raw, width, size).map(({ text }) => text),
    positioned, normalizedOffsets,
  };
}

export function databasePdfFileHref(value: string, origin: string | undefined) {
  const external = externalFileHref(value);
  const local = origin && /^\/uploads\/[A-Za-z0-9_-]+\.(?:png|jpg|gif|webp)$/i.test(value);
  try {
    if (external) return new URL(external).href;
    if (local) return externalFileHref(new URL(value, origin).href);
  } catch {
    return undefined;
  }
}

export function drawDatabasePdfLink(page: PDFPage, link: DatabasePdfLink, x: number, y: number, width: number, size: number) {
  const context = page.doc.context;
  const ascii = (value: string) => PDFHexString.of(Array.from(new TextEncoder().encode(value),
    (byte) => byte.toString(16).padStart(2, '0')).join(''));
  const action = 'href' in link
    ? { Type: 'Action', S: 'URI', URI: ascii(link.href) }
    : { Type: 'Action', S: 'GoToR', D: [0, 'Fit'], F: {
      Type: 'Filespec', F: ascii(link.path.replace(/[^\x20-\x7E]/gu, encodeURIComponent)), UF: PDFHexString.fromText(link.path),
    } };
  const annotation = context.register(context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [x, y - size * 0.2, x + width, y + size],
    Border: [0, 0, 0],
    A: action,
  }));
  page.node.addAnnot(annotation);
}

export async function createDatabasePdfLayout(options: Pick<DatabaseExportPdfOptions, 'locale' | 'scale' | 'pageSize' | 'signal' | 'loadFont'>,
  title: string) {
  const {
    locale, scale = 100, signal, loadFont = loadDatabasePdfFont,
    pageSize = /^(?:en|en-US|en-CA)$/i.test(locale ?? '') ? 'letter' : 'a4',
  } = options;
  signal?.throwIfAborted();
  if (!Number.isFinite(scale) || scale <= 10 || scale >= 200 || !Object.hasOwn(PAPER_SIZES, pageSize)) throw new Error();

  const [pdf, fontBytes] = await Promise.all([PDFDocument.create({ updateMetadata: false }), loadFont(signal)]);
  signal?.throwIfAborted();
  pdf.registerFontkit(fontkit);
  // pdf-lib's full-font width table is keyed by the Unicode cmap. Contextual spaces
  // and ligatures lack those widths, so readers otherwise fall back to a full em.
  // Subsetting this face can drop glyph contours even when text extraction succeeds.
  const font = await pdf.embedFont(fontBytes, { features: { calt: false, ccmp: false, liga: false, clig: false, locl: false } });
  pdf.setTitle(title);
  pdf.setLanguage(locale || 'en');
  const [pageWidth, pageHeight] = PAPER_SIZES[pageSize];
  const outer = 32;
  const available = pageWidth - 2 * outer;
  const ratio = scale / 100;
  return { pdf, font, pageWidth, pageHeight, outer, available, ratio, ...textWrapper(font, locale), finish };

  async function finish() {
    const pages = pdf.getPages();
    for (let i = 0; i < pages.length; i++) {
      const size = 8;
      const number = `${i + 1} / ${pages.length}`;
      pages[i].drawText(number, { x: pageWidth - outer - font.widthOfTextAtSize(number, size), y: outer,
        font, size, color: PDF_MUTED });
    }
    signal?.throwIfAborted();
    const bytes = await pdf.save();
    signal?.throwIfAborted();
    return bytes;
  }
}

export async function renderDatabaseTablePdf(options: DatabaseExportPdfOptions, navigation?: TableNavigation) {
  const { data, choices, origin, includeFiles = true, signal, titleFallback = 'Untitled' } = options;
  const title = data.title || titleFallback;
  const { pdf, font, pageWidth, pageHeight, outer, available, ratio, wrap, finish } = await createDatabasePdfLayout(options, title);
  const { rows, properties, getCell } = projectDatabaseExport(options, choices);
  const bodySize = 10 * ratio;
  const bodyLine = 15 * ratio;
  const padding = 6 * ratio;
  const titleSize = 20 * ratio;
  const titleLine = 27 * ratio;
  const titleLines = wrap(title, available, titleSize);
  if (titleLines.length > 3) {
    titleLines.length = 3;
    titleLines[2] = wrap(`${titleLines[2]}…`, available, titleSize)[0];
  }
  const bands = columnBands(properties, available, ratio, options.view.widths);
  const sheets = bands.length ? bands : [[]];
  for (const band of sheets) {
    const bottom = outer + 16;
    const navigationHeight = navigation?.parent ? 20 * ratio : 0;
    const headerTop = pageHeight - outer - titleLines.length * titleLine - 10 * ratio - navigationHeight;
    const maxHeaderHeight = (headerTop - bottom) / 2;
    let headerSize = bodySize;
    let headerLine = bodyLine;
    let headers = wrapHeaders();
    let headerHeight = measureHeaders();
    while (headerHeight > maxHeaderHeight && headerSize > 3) {
      headerSize *= 0.85;
      headerLine *= 0.85;
      headers = wrapHeaders();
      headerHeight = measureHeaders();
    }
    let { page, top } = startPage();
    const fullPageLines = Math.floor((top - bottom - 2 * padding) / bodyLine);
    for (let rowIndex = 0; rowIndex < rows.length && band.length; rowIndex++) {
      signal?.throwIfAborted();
      const cells = band.map((column) => cellLines(rows[rowIndex], column));
      const total = Math.max(...cells.map(({ length }) => length));
      let offset = 0;
      while (offset < total) {
        const fits = Math.floor((top - bottom - 2 * padding) / bodyLine);
        if (fits < 1 || (offset === 0 && fits < total && total <= fullPageLines)) {
          ({ page, top } = startPage());
          continue;
        }
        const count = Math.min(fits, total - offset);
        const height = count * bodyLine + 2 * padding;
        let x = outer;
        for (let columnIndex = 0; columnIndex < band.length; columnIndex++) {
          const { width } = band[columnIndex];
          const lines = cells[columnIndex].slice(offset, offset + count);
          page.drawRectangle({
            x, y: top - height, width, height, color: rowIndex % 2 ? STRIPE : undefined,
            borderColor: GRID, borderWidth: 0.45,
          });
          for (let i = 0; i < lines.length; i++) {
            const { text, link } = lines[i];
            if (!text) continue;
            const y = top - padding - bodySize - i * bodyLine;
            page.drawText(text, { x: x + padding, y, font, size: bodySize, color: link ? PDF_LINK : PDF_TEXT });
            if (link) drawDatabasePdfLink(page, link, x + padding, y, font.widthOfTextAtSize(text, bodySize), bodySize);
          }
          x += width;
        }
        top -= height;
        offset += count;
      }
    }

    function wrapHeaders() {
      return band.map(({ property, width }) => wrap(property.name, width - 2 * padding, headerSize));
    }

    function measureHeaders() {
      return band.length ? Math.max(...headers.map(({ length }) => length)) * headerLine + 2 * padding : 0;
    }

    function startPage() {
      const page = pdf.addPage([pageWidth, pageHeight]);
      let top = pageHeight - outer;
      if (navigation?.parent) {
        const { title, path } = navigation.parent;
        const text = wrap(`‹ ${title}`, available, bodySize)[0];
        if (text) {
          page.drawText(text, { x: outer, y: top - bodySize, font, size: bodySize, color: PDF_LINK });
          drawDatabasePdfLink(page, { path }, outer, top - bodySize, font.widthOfTextAtSize(text, bodySize), bodySize);
        }
        top -= navigationHeight;
      }
      for (const text of titleLines) {
        if (text) page.drawText(text, { x: outer, y: top - titleSize, font, size: titleSize, color: PDF_TEXT });
        top -= titleLine;
      }
      top -= 10 * ratio;
      let x = outer;
      for (let i = 0; i < band.length; i++) {
        const { width } = band[i];
        page.drawRectangle({
          x, y: top - headerHeight, width, height: headerHeight, color: HEADER, borderColor: GRID, borderWidth: 0.45,
        });
        for (let line = 0; line < headers[i].length; line++) {
          const text = headers[i][line];
          if (text) page.drawText(text, {
            x: x + padding, y: top - padding - headerSize - line * headerLine, font, size: headerSize, color: PDF_TEXT,
          });
        }
        x += width;
      }
      top -= headerHeight;
      if (band.length && top - bottom < bodyLine + 2 * padding) throw new Error();
      return { page, top };
    }

    function cellLines(row: DbRow, { property, width }: Column): Line[] {
      const cellWidth = width - 2 * padding;
      if (property.type !== 'file') {
        const path = property.type === 'title' ? navigation?.rows.get(row.id) : undefined;
        const link = path ? { path } : undefined;
        const caption = getCell(row, property).text || (link ? titleFallback : '');
        return wrap(caption, cellWidth, bodySize).map((text) => ({ text, link }));
      }
      if (!includeFiles) return [{ text: '' }];
      const values = rowValue(data, row, property);
      const files = (Array.isArray(values) ? values : [values]).filter((value): value is string => typeof value === 'string' && !!value);
      if (!files.length) return [{ text: '' }];
      return files.flatMap((value) => {
        const href = databasePdfFileHref(value, origin);
        return wrap(value, cellWidth, bodySize).map((text) => ({ text, link: href ? { href } : undefined }));
      });
    }
  }

  return finish();
}

export async function exportDatabasePdf(options: DatabaseExportPdfOptions): Promise<{ blob: Blob; filename: string }> {
  const { data, titleFallback = 'Untitled' } = options;
  const filename = `${databaseExportSafeName(data.title) || databaseExportSafeName(titleFallback) || 'Untitled'}.pdf`;
  const bytes = await renderDatabaseTablePdf(options);
  return { blob: new Blob([Uint8Array.from(bytes).buffer], { type: 'application/pdf' }), filename };
}
