import { zipSync, type Zippable } from 'fflate';
import { isLinkedViewId } from '../../../worker/src/lib/database-linked';
import { MAX_UPLOAD_BYTES } from '../../../worker/src/lib/upload-format';
import {
  DATABASE_EXPORT_UPLOAD, databaseExportArchivePaths, databaseExportFileUrls, databaseExportSafeName, projectDatabaseExport,
  type DatabaseExportData, type DatabaseExportOptions, type DatabaseExportPage,
} from './databaseExport';
import {
  loadDatabasePdfFont, renderDatabaseTablePdf, type DatabaseExportPdfOptions,
} from './databaseExportPdf';
import {
  databasePdfDocumentStrings, renderDatabaseDocumentPdf, type DatabasePdfArchiveReference, type DatabasePdfDocumentContent,
} from './databaseExportPdfDocument';
import { rowValue } from './databaseView';
import type { Block } from './editor/block-types';
import { isParseError, parseContent } from './editor/serialization';

type ExportablePage = DatabaseExportPage & { wrappedKey?: string | null };

interface PdfArchiveLoaders {
  loadPage?: (id: string) => Promise<ExportablePage | null>;
  loadAsset?: DatabaseExportOptions['loadAsset'];
  loadLinkedView?: DatabaseExportOptions['loadLinkedView'];
}

export interface DatabaseExportPdfArchiveOptions extends DatabaseExportPdfOptions, PdfArchiveLoaders {
  databaseId: string;
  createFolders: boolean;
  loadPage: NonNullable<PdfArchiveLoaders['loadPage']>;
}

export interface DocumentExportPdfOptions extends Omit<DatabaseExportPdfOptions, keyof DatabaseExportData>, PdfArchiveLoaders {
  page: ExportablePage;
  includeSubpages?: boolean;
  createFolders?: boolean;
}

type PackageRoot = { kind: 'table'; id: string; database: DatabaseExportData } | { kind: 'document'; page: ExportablePage };

interface Entry extends DatabasePdfArchiveReference {
  folder: string;
  parent?: Entry;
}

interface TableEntry extends Entry {
  kind: 'table';
  projection: ReturnType<typeof projectDatabaseExport>;
  source: DatabaseExportData;
  rows: Map<string, Entry>;
}

interface DocumentEntry extends Entry {
  kind: 'document';
  blocks: Block[];
  fields: DatabasePdfDocumentContent['fields'];
  children: Entry[];
  linked: Map<string, DatabaseExportData>;
}

function* documentBlocks(blocks: readonly Block[]): Iterable<Block> {
  for (const block of blocks) {
    yield block;
    yield* documentBlocks(block.children);
  }
}

function* tableFileUrls({ data, properties, rows }: TableEntry['projection']) {
  const files = properties.filter(({ type }) => type === 'file');
  if (!files.length) return;
  for (const row of rows) for (const property of files) yield* databaseExportFileUrls(rowValue(data, row, property));
}

function relativePath(from: string, to: string) {
  const parents = from.split('/').slice(0, -1);
  const parts = to.split('/');
  let common = 0;
  while (common < parents.length && common < parts.length && parents[common] === parts[common]) common++;
  return '../'.repeat(parents.length - common) + parts.slice(common).join('/');
}

export function exportDatabasePdfArchive(options: DatabaseExportPdfArchiveOptions): Promise<{ blob: Blob; filename: string }> {
  return exportPdfPackage({ kind: 'table', id: options.databaseId, database: options }, options);
}

export async function exportDocumentPdf({ page, ...options }: DocumentExportPdfOptions): Promise<{ blob: Blob; filename: string }> {
  if (page.type !== 'doc' || page.wrappedKey) throw new Error();
  return exportPdfPackage({ kind: 'document', page }, options);
}

async function exportPdfPackage(source: PackageRoot, options: Omit<DocumentExportPdfOptions, 'page'>) {
  const {
    titleFallback = 'Untitled', createFolders, signal, loadPage, loadLinkedView, loadAsset,
    includeFiles = true, loadFont = loadDatabasePdfFont,
  } = options;
  signal?.throwIfAborted();
  const archive = source.kind === 'table' || options.includeSubpages === true;
  const title = (source.kind === 'table' ? source.database.data.title : source.page.title) || titleFallback;
  const fallback = databaseExportSafeName(titleFallback) || 'Untitled';
  const base = databaseExportSafeName(title) || fallback;
  const rootPath = `${base}.pdf`;
  const allocate = databaseExportArchivePaths(fallback, rootPath);
  const seen = new Map<string, Entry>();
  const planned: Array<TableEntry | DocumentEntry> = [];
  const assets = new Map<string, { name: string; bytes: Uint8Array }>();
  const assetFolder = base.normalize('NFKC').toLowerCase() === 'assets' ? 'assets (2)' : 'assets';
  const root = { title, path: rootPath, folder: createFolders ? base : '' };

  function addEntry(title: string, parent: Entry) {
    const stem = allocate(parent.folder, title, 'pdf');
    return { title, path: `${stem}.pdf`, folder: createFolders ? stem : '', parent };
  }

  async function readPage(id: string, parentId: string) {
    if (seen.has(id)) return;
    signal?.throwIfAborted();
    const page = await loadPage?.(id);
    signal?.throwIfAborted();
    if (page?.id === id && page.parentId === parentId && !page.wrappedKey) return page;
  }

  async function readAsset(url: string) {
    signal?.throwIfAborted();
    const asset = await loadAsset?.(url);
    signal?.throwIfAborted();
    return asset && asset.bytes.length > 0 && asset.bytes.length <= MAX_UPLOAD_BYTES ? asset : null;
  }

  function fieldsFor(projection: TableEntry['projection'], row: TableEntry['projection']['rows'][number]): DocumentEntry['fields'] {
    const fields: Array<DocumentEntry['fields'][number]> = [];
    for (const property of projection.properties) {
      if (property.type === 'title') continue;
      if (property.type === 'file') {
        if (!includeFiles) continue;
        const urls = databaseExportFileUrls(rowValue(projection.data, row, property));
        if (urls.length) fields.push({ name: property.name, value: '', files: urls });
      } else {
        const value = projection.getCell(row, property).text;
        if (value) fields.push({ name: property.name, value });
      }
    }
    return fields;
  }

  async function addTable(source: DatabaseExportData, id: string, entry: Entry) {
    const projection = projectDatabaseExport({ ...options, ...source });
    const table: TableEntry = { ...entry, kind: 'table', projection, source, rows: new Map() };
    seen.set(id, table);
    planned.push(table);
    for (let offset = 0; offset < projection.rows.length; offset += 8) {
      signal?.throwIfAborted();
      const batch = projection.rows.slice(offset, offset + 8);
      const documents = await Promise.all(batch.map((row) => row.pageId ? readPage(row.pageId, id) : undefined));
      for (const [index, row] of batch.entries()) {
        const title = (projection.titleProperty ? projection.getCell(row, projection.titleProperty).text : '') || titleFallback;
        const doc = documents[index];
        if (row.pageId && doc?.type !== 'doc') continue;
        const added = await addDocument(title, table, doc, fieldsFor(projection, row));
        if (added) table.rows.set(row.id, added);
      }
    }
    return table;
  }

  async function addDocument(title: string, parent: Entry | undefined, page?: ExportablePage, fields: DocumentEntry['fields'] = []) {
    if (page && seen.has(page.id)) return;
    let blocks: Block[] = [];
    if (page) {
      try { blocks = parseContent(page.content); } catch { return; }
      if (isParseError(blocks)) return;
    }
    const entry: DocumentEntry = {
      ...(parent ? addEntry(title, parent) : root), kind: 'document', blocks, fields, children: [], linked: new Map(),
    };
    planned.push(entry);
    if (!page) return entry;
    seen.set(page.id, entry);
    if (archive) {
      for (const id of page.childIds ?? []) {
        const child = await readPage(id, page.id);
        if (!child) continue;
        const childTitle = child.title || titleFallback;
        const added = child.type === 'doc'
          ? await addDocument(childTitle, entry, child)
          : child.database && await addTable(child.database, child.id, addEntry(childTitle, entry));
        if (added) entry.children.push(added);
      }
    }
    if (loadLinkedView) {
      const ids = new Set<string>();
      for (const block of documentBlocks(blocks))
        if (block.type === 'linkedDatabase' && isLinkedViewId(block.props.linkedViewId)) ids.add(block.props.linkedViewId);
      for (const linkedId of ids) {
        signal?.throwIfAborted();
        const projection = await loadLinkedView(page.id, linkedId);
        signal?.throwIfAborted();
        if (projection) entry.linked.set(linkedId, projection);
      }
    }
    return entry;
  }

  const [fontBytes, { subsetDatabasePdfFont }, rootEntry] = await Promise.all([
    loadFont(signal), import('./databasePdfArchiveFont'), source.kind === 'table'
      ? addTable(source.database, source.id, root)
      : addDocument(title, undefined, source.page),
  ]);
  if (!rootEntry) throw new Error();

  const entries: Zippable = Object.create(null);
  const assetEntries = new Map<string, Uint8Array>();
  const encoder = new TextEncoder();
  if (planned.length > 65_535) throw new Error('The export is too large for a ZIP file.');
  let zipSize = 22;
  let fileCount = 0;
  function accountArchiveFile(path: string, bytes: Uint8Array) {
    const pathLength = encoder.encode(path).length;
    zipSize += 76 + 2 * pathLength + bytes.length;
    if (++fileCount > 65_535 || pathLength > 65_535 || zipSize > 0xffffffff) throw new Error('The export is too large for a ZIP file.');
  }

  function* documentFileUrls(entry: DocumentEntry): Iterable<string> {
    for (const field of entry.fields) if (field.files) yield* field.files;
    const linkedIds = new Set<string>();
    for (const block of documentBlocks(entry.blocks)) {
      if (block.type === 'urlEmbed') {
        if (block.props.url) yield block.props.url;
      } else if (block.type === 'linkedDatabase') {
        const id = block.props.linkedViewId;
        const linked = id ? entry.linked.get(id) : undefined;
        if (!id || !linked || linkedIds.has(id)) continue;
        if (block.props.linkedDisplay === 'page' && linked.sourceId && seen.has(linked.sourceId)) continue;
        linkedIds.add(id);
        yield* tableFileUrls(projectDatabaseExport({ ...options, ...linked }));
      } else if (block.type !== 'codeBlock' && block.type !== 'mathBlock') {
        for (const inline of block.content)
          if (inline.type === 'text' && inline.styles.link) yield inline.styles.link;
      }
    }
  }

  if (archive && includeFiles && loadAsset) {
    const uploads = new Set<string>();
    for (const entry of planned) {
      signal?.throwIfAborted();
      for (const url of entry.kind === 'table' ? tableFileUrls(entry.projection) : documentFileUrls(entry))
        if (DATABASE_EXPORT_UPLOAD.test(url)) uploads.add(url);
    }
    const urls = [...uploads];
    for (let offset = 0; offset < urls.length; offset += 8) {
      signal?.throwIfAborted();
      const batch = urls.slice(offset, offset + 8);
      const loaded = await Promise.all(batch.map((url) => readAsset(url)));
      signal?.throwIfAborted();
      for (const [index, url] of batch.entries()) {
        const asset = loaded[index];
        if (!asset) continue;
        const [, basename, suffix] = DATABASE_EXPORT_UPLOAD.exec(url)!;
        const extension = suffix.toLowerCase();
        const name = asset.name.replace(/\.[A-Za-z0-9]+$/, '') || basename;
        const path = `${allocate(createFolders ? assetFolder : '', name, extension)}.${extension}`;
        if (planned.length + assetEntries.size >= 65_535) throw new Error('The export is too large for a ZIP file.');
        accountArchiveFile(path, asset.bytes);
        assets.set(url, asset);
        assetEntries.set(path, asset.bytes);
      }
    }
  }
  const previewAsset = archive ? (assets.size ? async (url: string) => assets.get(url) ?? null : undefined)
    : includeFiles && loadAsset ? readAsset : undefined;
  for (const entry of planned) {
    signal?.throwIfAborted();
    const from = (target: Entry) => relativePath(entry.path, target.path);
    const reference = (target: Entry) => ({ title: target.title, path: from(target) });
    let bytes: Uint8Array;
    if (entry.kind === 'table') {
      const { projection } = entry;
      const tableStrings = function* (): Iterable<string> {
        yield '‹';
        yield entry.title;
        yield titleFallback;
        if (entry.parent) yield entry.parent.title;
        for (const property of projection.properties) yield property.name;
        for (const row of projection.rows) for (const property of projection.properties)
          if (includeFiles || property.type !== 'file') yield projection.getCell(row, property).text;
      };
      bytes = await renderDatabaseTablePdf({
        ...options, ...entry.source, titleFallback: entry.title,
        loadFont: async () => subsetDatabasePdfFont(fontBytes, tableStrings()),
      }, {
        parent: entry.parent ? reference(entry.parent) : undefined,
        rows: new Map([...entry.rows].map(([id, target]) => [id, from(target)])),
      });
    } else {
      const content: DatabasePdfDocumentContent = {
        title: entry.title, blocks: entry.blocks, fields: entry.fields, parent: entry.parent ? reference(entry.parent) : undefined,
        children: entry.children.map(reference), linked: entry.linked,
        resolvePage: (id) => {
          const target = archive && seen.get(id);
          return target ? reference(target) : undefined;
        },
      };
      bytes = await renderDatabaseDocumentPdf(content, {
        ...options,
        loadFont: async () => subsetDatabasePdfFont(fontBytes, databasePdfDocumentStrings(content, options)),
        loadAsset: previewAsset,
      });
    }
    if (!archive) return { blob: new Blob([Uint8Array.from(bytes).buffer], { type: 'application/pdf' }), filename: rootPath };
    accountArchiveFile(entry.path, bytes);
    entries[entry.path] = bytes;
  }
  for (const [path, bytes] of assetEntries) entries[path] = bytes;
  signal?.throwIfAborted();
  const zip = zipSync(entries, { level: 0, mtime: new Date(1980, 0, 1) });
  return { blob: new Blob([zip], { type: 'application/zip' }), filename: `${base}.zip` };
}
