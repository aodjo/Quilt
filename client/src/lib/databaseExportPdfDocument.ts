import { rgb, type PDFImage } from 'pdf-lib';
import type { Block, InlineContent } from './editor/block-types';
import type { DatabaseExportData, DatabaseExportOptions } from './databaseExport';
import { projectDatabaseExport } from './databaseExport';
import {
  createDatabasePdfLayout, databasePdfFileHref, drawDatabasePdfLink, type DatabaseExportPdfOptions,
  type DatabasePdfLink, PDF_LINK, PDF_MUTED, PDF_TEXT,
} from './databaseExportPdf';

export interface DatabasePdfArchiveReference {
  title: string;
  path: string;
}

export interface DatabasePdfDocumentContent {
  title: string;
  blocks: readonly Block[];
  fields: ReadonlyArray<{ name: string; value: string; files?: string[] }>;
  parent?: DatabasePdfArchiveReference;
  children: readonly DatabasePdfArchiveReference[];
  linked: ReadonlyMap<string, DatabaseExportData>;
  resolvePage: (id: string) => DatabasePdfArchiveReference | undefined;
}

type DocumentPdfOptions = Pick<DatabaseExportPdfOptions, 'locale' | 'pageSize' | 'scale' | 'origin' | 'signal' | 'loadFont' | 'includeFiles' | 'choices'>
  & Pick<DatabaseExportOptions, 'loadAsset'>;

const QUOTE_BAR = rgb(0.67, 0.72, 0.8);
const SOFT_FILL = rgb(0.95, 0.96, 0.98);

const inlineText = (item: InlineContent) => item.type === 'text' ? item.text : `@${item.name}`;
const blockText = (block: Block) => block.content.map(inlineText).join('');

function databaseCellText(projection: ReturnType<typeof projectDatabaseExport>, row: (typeof projection.rows)[number],
  property: (typeof projection.properties)[number], includeFiles: boolean | undefined) {
  return includeFiles === false && property.type === 'file' ? '' : projection.getCell(row, property).text;
}

export function* databasePdfDocumentStrings(content: DatabasePdfDocumentContent, options: DocumentPdfOptions): Iterable<string> {
  yield '‹ •';
  yield content.title;
  if (content.parent) yield content.parent.title;
  for (const child of content.children) yield child.title;
  for (const { name, value, files } of content.fields) {
    yield name;
    yield value;
    if (files) yield* files;
  }
  const walk = function* (blocks: readonly Block[]): Iterable<string> {
    for (const block of blocks) {
      yield blockText(block);
      if (block.props.latex) yield block.props.latex;
      if (block.props.url) yield block.props.url;
      yield* walk(block.children);
    }
  };
  yield* walk(content.blocks);
  for (const linked of content.linked.values()) {
    yield linked.data.title || linked.view.name;
    if (linked.sourceId) yield content.resolvePage(linked.sourceId)?.title || '';
    const projected = projectDatabaseExport({ ...options, ...linked });
    for (const property of projected.properties) yield property.name;
    for (const row of projected.rows) for (const property of projected.properties)
      yield databaseCellText(projected, row, property, options.includeFiles);
  }
}

export async function renderDatabaseDocumentPdf(content: DatabasePdfDocumentContent, options: DocumentPdfOptions) {
  const { title, fields, blocks, parent, children, linked, resolvePage } = content;
  const { pdf, font, pageWidth, pageHeight, outer, available, ratio, positioned, normalizedOffsets, finish } =
    await createDatabasePdfLayout(options, title);
  const baseSize = 10.5 * ratio;
  const bottom = outer + 16;
  let page = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - outer;
  const images = new Map<string, PDFImage | undefined>();

  type Style = {
    indent?: number;
    size?: number;
    after?: number;
    decoration?: 'code' | 'quote';
    muted?: boolean;
    link?: DatabasePdfLink;
    inlineLinks?: Array<{ start: number; end: number; link: DatabasePdfLink }>;
    inlineOffset?: number;
  };

  function ensureSpace(height: number) {
    if (y - height >= bottom) return;
    page = pdf.addPage([pageWidth, pageHeight]);
    y = pageHeight - outer;
  }

  function write(text: string, style: Style = {}) {
    const { indent = 0, size = baseSize, after = 5 * ratio, decoration, muted, link, inlineLinks = [], inlineOffset = 0 } = style;
    const inset = decoration ? 7 * ratio : 0;
    const width = available - indent - inset * 2;
    const x = outer + indent;
    const lineHeight = size * 1.48;
    const offsets = normalizedOffsets(text, inlineLinks.flatMap(({ start, end }) => [start + inlineOffset, end + inlineOffset]));
    const spans = inlineLinks.map(({ start, end, link }) => ({
      start: offsets.get(start + inlineOffset)!, end: offsets.get(end + inlineOffset)!, link,
    }));
    let nextSpan = 0;
    for (const { text: line, start: lineStart } of positioned(text, width, size, decoration === 'code')) {
      ensureSpace(lineHeight);
      if (decoration === 'code') page.drawRectangle({ x, y: y - lineHeight, width: available - indent, height: lineHeight, color: SOFT_FILL });
      if (decoration === 'quote') page.drawRectangle({ x, y: y - lineHeight, width: 2 * ratio, height: lineHeight, color: QUOTE_BAR });
      if (line) {
        const baseline = y - size * 1.12;
        page.drawText(line, { x: x + inset, y: baseline, font, size, color: link ? PDF_LINK : muted ? PDF_MUTED : PDF_TEXT });
        if (link) drawDatabasePdfLink(page, link, x + inset, baseline, font.widthOfTextAtSize(line, size), size);
        const lineEnd = lineStart + line.length;
        while (nextSpan < spans.length && spans[nextSpan].end <= lineStart) nextSpan++;
        for (let i = nextSpan; i < spans.length && spans[i].start < lineEnd; i++) {
          const inline = spans[i];
          const start = Math.max(inline.start - lineStart, 0), end = Math.min(inline.end - lineStart, line.length);
          if (start >= end) continue;
          const left = x + inset + font.widthOfTextAtSize(line.slice(0, start), size);
          const linkWidth = font.widthOfTextAtSize(line.slice(start, end), size);
          drawDatabasePdfLink(page, inline.link, left, baseline, linkWidth, size);
          page.drawLine({ start: { x: left, y: baseline - 1 }, end: { x: left + linkWidth, y: baseline - 1 },
            color: PDF_LINK, thickness: 0.55 });
        }
      }
      y -= lineHeight;
    }
    y -= after;
  }

  function authoredLink(value: string): DatabasePdfLink | undefined {
    if (options.includeFiles === false && value.startsWith('/uploads/')) return;
    const internal = /^\/([A-Za-z0-9_-]{1,128})(?:#[A-Za-z0-9_-]+)?$/.exec(value);
    const target = internal && resolvePage(internal[1]);
    if (target) return { path: target.path };
    const href = databasePdfFileHref(value, options.origin);
    return href ? { href } : undefined;
  }

  async function showImage(url: string, indent: number) {
    if (!options.loadAsset || options.includeFiles === false || !/^\/uploads\/[A-Za-z0-9_-]+\.(?:jpg|png)$/i.test(url)) return;
    if (!images.has(url)) {
      const asset = await options.loadAsset(url);
      if (!asset) { images.set(url, undefined); return; }
      let image: PDFImage | undefined;
      try {
        if (/\.png$/i.test(url)) {
          if (asset.bytes.length >= 24) {
            const header = new DataView(asset.bytes.buffer, asset.bytes.byteOffset, 24);
            const width = header.getUint32(16), height = header.getUint32(20);
            if (header.getUint32(12) === 0x49484452 && width * height <= 16_000_000)
              image = await pdf.embedPng(asset.bytes);
          }
        } else {
          const candidate = await pdf.embedJpg(asset.bytes);
          if (candidate.width * candidate.height <= 16_000_000) image = candidate;
        }
      } catch {
        // A malformed image can remain a link without blocking export of the document.
      }
      images.set(url, image);
    }
    const image = images.get(url);
    if (!image) return;
    const size = image.scaleToFit(Math.min(available - indent, image.width), Math.min(225 * ratio, image.height));
    ensureSpace(size.height + 7 * ratio);
    page.drawImage(image, { x: outer + indent, y: y - size.height, ...size });
    y -= size.height + 7 * ratio;
  }

  async function writeBlocks(items: readonly Block[], depth: number) {
    const indent = Math.min(depth * 14 * ratio, available * 0.33);
    let number = 0;
    for (const block of items) {
      options.signal?.throwIfAborted();
      const text = blockText(block);
      number = block.type === 'numberedListItem' ? number + 1 : 0;
      let inlineOffset = 0;
      const inlineLinks = block.content.flatMap((entry) => {
        const value = inlineText(entry);
        const start = inlineOffset;
        inlineOffset += value.length;
        const styleUrl = entry.type === 'text' ? entry.styles.link : undefined;
        const page = entry.type === 'mention' && entry.mentionType === 'page' ? resolvePage(entry.id) : undefined;
        const link = page ? { path: page.path } : styleUrl ? authoredLink(styleUrl) : undefined;
        return link && value.trim() ? [{ start, end: inlineOffset, link }] : [];
      });
      const style = { indent, inlineLinks };
      switch (block.type) {
        case 'heading': {
          const size = (block.props.level === 3 ? 12 : block.props.level === 2 ? 14 : 16) * ratio;
          ensureSpace(size * 2.6);
          if (text) write(text, { ...style, size });
          break;
        }
        case 'bulletListItem': write(`• ${text}`, { ...style, inlineOffset: 2 }); break;
        case 'numberedListItem': {
          const prefix = `${number}. `;
          write(prefix + text, { ...style, inlineOffset: prefix.length });
          break;
        }
        case 'checkListItem': write(`[${block.props.checked ? 'x' : ' '}] ${text}`, { ...style, inlineOffset: 4 }); break;
        case 'quote': write(text, { ...style, decoration: 'quote' }); break;
        case 'codeBlock': write(text, { indent, decoration: 'code' }); break;
        case 'mathBlock': write(block.props.latex || text, { indent, decoration: 'code' }); break;
        case 'urlEmbed': {
          const url = block.props.url;
          const upload = url?.startsWith('/uploads/');
          if (!upload || options.includeFiles !== false) {
            if (url) await showImage(url, indent);
            write(text || url || '', { indent, link: url ? authoredLink(url) : undefined });
          }
          break;
        }
        case 'linkedDatabase': {
          const saved = block.props.linkedViewId && linked.get(block.props.linkedViewId);
          if (!saved) break;
          const target = saved.sourceId ? resolvePage(saved.sourceId) : undefined;
          const title = saved.data.title || target?.title || saved.view.name;
          write(title, { indent, size: 13 * ratio, link: target ? { path: target.path } : undefined });
          if (target && block.props.linkedDisplay === 'page') break;
          const projected = projectDatabaseExport({ ...options, ...saved });
          if (projected.properties.length) write(projected.properties.map(({ name }) => name).join('  |  '), { indent, muted: true });
          for (const row of projected.rows) {
            write(projected.properties.map((property) => databaseCellText(projected, row, property, options.includeFiles)).join('  |  '),
              { indent, after: 3 * ratio });
          }
          break;
        }
        default: if (text) write(text, style); break;
      }
      await writeBlocks(block.children, depth + 1);
    }
  }

  if (parent) write(`‹ ${parent.title}`, { link: { path: parent.path }, after: 9 * ratio, size: 9 * ratio });
  write(title, { size: 21 * ratio, after: 11 * ratio });
  for (const { name, value, files } of fields) {
    if (value) write(`${name}: ${value}`);
    if (files?.length) {
      write(name, { muted: true });
      for (const file of files) {
        await showImage(file, 9 * ratio);
        write(file, { indent: 9 * ratio, link: authoredLink(file) });
      }
    }
  }
  if (fields.length) y -= 4 * ratio;
  await writeBlocks(blocks, 0);
  if (children.length) {
    y -= 4 * ratio;
    for (const child of children) write(child.title, { link: { path: child.path } });
  }
  return finish();
}
