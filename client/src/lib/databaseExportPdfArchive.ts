import { zipSync, type Zippable } from 'fflate';
import { isLinkedViewId } from '../../../worker/src/lib/database-linked';
import {
  databaseExportArchivePaths, databaseExportSafeName, projectDatabaseExport,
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

export interface DatabaseExportPdfArchiveOptions extends DatabaseExportPdfOptions {
  databaseId: string;
  createFolders: boolean;
  loadPage: (id: string) => Promise<DatabaseExportPage | null>;
  loadAsset?: DatabaseExportOptions['loadAsset'];
  loadLinkedView?: DatabaseExportOptions['loadLinkedView'];
}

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
  parent: Entry;
  blocks: Block[];
  fields: DatabasePdfDocumentContent['fields'];
  children: Entry[];
  linked: Map<string, DatabaseExportData>;
}

function relativePath(from: string, to: string) {
  const parents = from.split('/').slice(0, -1);
  const parts = to.split('/');
  let common = 0;
  while (common < parents.length && common < parts.length && parents[common] === parts[common]) common++;
  return '../'.repeat(parents.length - common) + parts.slice(common).join('/');
}

export async function exportDatabasePdfArchive(options: DatabaseExportPdfArchiveOptions): Promise<{ blob: Blob; filename: string }> {
  const {
    data, databaseId, titleFallback = 'Untitled', createFolders, choices, signal, loadPage, loadLinkedView, loadAsset,
    includeFiles = true, loadFont = loadDatabasePdfFont,
  } = options;
  signal?.throwIfAborted();
  const fallback = databaseExportSafeName(titleFallback) || 'Untitled';
  const base = databaseExportSafeName(data.title) || fallback;
  const rootPath = `${base}.pdf`;
  const allocate = databaseExportArchivePaths(fallback, rootPath);
  const seen = new Map<string, Entry>();
  const planned: Array<TableEntry | DocumentEntry> = [];
  const assets = new Map<string, ReturnType<NonNullable<typeof loadAsset>>>();
  const root = { title: data.title || titleFallback, path: rootPath, folder: createFolders ? base : '' };

  function addEntry(title: string, parent: Entry) {
    const stem = allocate(parent.folder, title, 'pdf');
    return { title, path: `${stem}.pdf`, folder: createFolders ? stem : '', parent };
  }

  async function readPage(id: string, parentId: string) {
    if (seen.has(id)) return;
    signal?.throwIfAborted();
    const page = await loadPage(id);
    signal?.throwIfAborted();
    if (page?.id === id && page.parentId === parentId) return page;
  }

  function fieldsFor(projection: TableEntry['projection'], row: TableEntry['projection']['rows'][number]): DocumentEntry['fields'] {
    const fields: Array<DocumentEntry['fields'][number]> = [];
    for (const property of projection.properties) {
      if (property.type === 'title') continue;
      if (property.type === 'file') {
        if (!includeFiles) continue;
        const raw = rowValue(projection.data, row, property);
        const urls = (Array.isArray(raw) ? raw : [raw]).filter((value): value is string => typeof value === 'string' && !!value);
        if (urls.length) fields.push({ name: property.name, value: '', files: urls });
      } else {
        const value = projection.getCell(row, property).text;
        if (value) fields.push({ name: property.name, value });
      }
    }
    return fields;
  }

  async function addTable(source: DatabaseExportData, id: string, entry: Entry) {
    const projection = projectDatabaseExport(source, choices);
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

  async function addDocument(title: string, parent: Entry, page?: DatabaseExportPage, fields: DocumentEntry['fields'] = []) {
    if (page && seen.has(page.id)) return;
    let blocks: Block[] = [];
    if (page) {
      try { blocks = parseContent(page.content); } catch { return; }
      if (isParseError(blocks)) return;
    }
    const entry: DocumentEntry = {
      ...addEntry(title, parent), kind: 'document', parent, blocks, fields, children: [], linked: new Map(),
    };
    planned.push(entry);
    if (!page) return entry;
    seen.set(page.id, entry);
    for (const id of page.childIds ?? []) {
      const child = await readPage(id, page.id);
      if (!child) continue;
      const childTitle = child.title || titleFallback;
      const added = child.type === 'doc'
        ? await addDocument(childTitle, entry, child)
        : child.database && await addTable(child.database, child.id, addEntry(childTitle, entry));
      if (added) entry.children.push(added);
    }
    if (loadLinkedView) {
      const ids = new Set<string>();
      const walk = (items: readonly Block[]) => {
        for (const block of items) {
          if (block.type === 'linkedDatabase' && isLinkedViewId(block.props.linkedViewId)) ids.add(block.props.linkedViewId);
          walk(block.children);
        }
      };
      walk(blocks);
      for (const linkedId of ids) {
        signal?.throwIfAborted();
        const projection = await loadLinkedView(page.id, linkedId);
        if (projection) entry.linked.set(linkedId, projection);
      }
    }
    return entry;
  }

  const [fontBytes, { subsetDatabasePdfFont }] = await Promise.all([
    loadFont(signal), import('./databasePdfArchiveFont'), addTable(options, databaseId, root),
  ]);

  const entries: Zippable = Object.create(null);
  const encoder = new TextEncoder();
  if (planned.length > 65_535) throw new Error('The export is too large for a ZIP file.');
  let zipSize = 22;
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
        title: entry.title, blocks: entry.blocks, fields: entry.fields, parent: reference(entry.parent),
        children: entry.children.map(reference), linked: entry.linked,
        resolvePage: (id) => {
          const target = seen.get(id);
          return target ? reference(target) : undefined;
        },
      };
      bytes = await renderDatabaseDocumentPdf(content, {
        ...options,
        loadFont: async () => subsetDatabasePdfFont(fontBytes, databasePdfDocumentStrings(content, options)),
        loadAsset: includeFiles && loadAsset ? (url) => {
          const cached = assets.get(url);
          if (cached) return cached;
          const request = loadAsset(url);
          assets.set(url, request);
          return request;
        } : undefined,
      });
    }
    const pathLength = encoder.encode(entry.path).length;
    zipSize += 76 + 2 * pathLength + bytes.length;
    if (pathLength > 65_535 || zipSize > 0xffffffff) throw new Error('The export is too large for a ZIP file.');
    entries[entry.path] = bytes;
  }
  signal?.throwIfAborted();
  const zip = zipSync(entries, { level: 0, mtime: new Date(1980, 0, 1) });
  return { blob: new Blob([zip], { type: 'application/zip' }), filename: `${base}.zip` };
}
