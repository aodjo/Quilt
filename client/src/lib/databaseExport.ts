import { zipSync, type Zippable } from 'fflate';
import type { DbData, DbProperty, DbRow, DbValue, DbView } from '../../../worker/src/lib/database-types';
import { isSafeDocumentLink } from '../../../worker/src/lib/document-blocks';
import { isLinkedViewId } from '../../../worker/src/lib/database-linked';
import { supportsPropertyComments } from '../../../worker/src/lib/database-property-comments';
import { UPLOAD_IMAGE_PATH as DATABASE_EXPORT_UPLOAD } from '../../../worker/src/lib/upload-format';
import type { Comment } from './api';
import { subItemViewRows } from './databaseSubItems';
import { rowValue, valueText, viewProperties } from './databaseView';
import type { Block, InlineContent } from './editor/block-types';
import { isParseError, parseContent } from './editor/serialization';
import {
  exportHtmlBlocks, exportHtmlChildLinks, exportHtmlDocument, exportHtmlMetadata, exportHtmlTable,
  exportRelativeHref, externalFileHref, type ExportHtmlLink, type ExportHtmlLinkedView, type ExportHtmlValue,
} from './databaseExportHtml';
import { exportHtmlComments, type DatabaseExportCommentLabels, type ExportCommentProperty } from './databaseExportComments';

export type { DatabaseExportCommentLabels } from './databaseExportComments';

export interface DatabaseExportData {
  data: DbData;
  view: DbView;
  sourceId?: string;
}

export interface DatabaseExportPage {
  id: string;
  title: string;
  parentId: string | null;
  type: 'doc' | 'database';
  content: string;
  wrappedKey?: string | null;
  childIds?: readonly string[];
  database?: DatabaseExportData;
}

interface ArchiveOptions {
  titleFallback?: string;
  locale?: string;
  format?: 'markdown' | 'html';
  includeSubpages: boolean;
  createFolders: boolean;
  includeFiles?: boolean;
  loadPage?: (id: string) => Promise<DatabaseExportPage | null>;
  loadLinkedView?: (pageId: string, linkId: string) => Promise<DatabaseExportData | null>;
  loadAsset?: (url: string) => Promise<{ name: string; bytes: Uint8Array } | null>;
  loadComments?: (pageId: string) => Promise<readonly Comment[]>;
  commentLabels?: Partial<DatabaseExportCommentLabels>;
  choices?: Record<string, readonly { id: string; title: string }[]>;
  signal?: AbortSignal;
}

export interface DatabaseExportOptions extends DatabaseExportData, ArchiveOptions {
  databaseId: string;
}

export interface DocumentExportOptions extends ArchiveOptions {
  page: DatabaseExportPage;
}

type Projection = ReturnType<typeof projectDatabaseExport>;
type ArchiveRoot = { id: string; title: string; projection: Projection; page?: never }
  | { id: string; title: string; page: DatabaseExportPage; projection?: never };
type ArchivePage = { path: string; title: string };
type AddArchiveFile = (path: string, contents: string | Uint8Array) => void;

const encoder = new TextEncoder();
const personTypes = new Set(['person', 'created_by', 'last_edited_by']);
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i;

export function databaseExportSafeName(name: string) {
  const cleaned = name.normalize('NFC').replace(/[<>:"/\\|?*\p{Cc}\p{Bidi_Control}]/gu, '_')
    .trim().replace(/^[. ]+|[. ]+$/g, '');
  let length = 0;
  const result: string[] = [];
  for (const character of cleaned) {
    length += encoder.encode(character).length;
    if (length > 150) break;
    result.push(character);
  }
  const base = result.join('').replace(/[. ]+$/g, '');
  return windowsDevice.test(base) ? `_${base}` : base;
}

function csvField(text: string, numeric = false) {
  // CSV quoting addresses delimiters, but does not stop spreadsheet formula evaluation.
  const start = text.replace(/^[\p{White_Space}\p{Cf}\p{Cc}]*/u, '');
  if (!numeric && (/^[=+\-@＝＋－＠]/u.test(start) || /^[\p{Cf} ]*[\t\r\n]/u.test(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function exportValueFormatter(data: DbData, property: DbProperty, choices: DatabaseExportOptions['choices']) {
  if (property.type === 'checkbox') return (value: DbValue) => String(value === true);
  if (property.type === 'relation' || personTypes.has(property.type)) {
    const labels = property.type === 'relation' ? data.relationOptions?.[property.id]
      : choices?.[property.id] ?? data.relationOptions?.[property.id];
    const byId = new Map(labels?.map(({ id, title }) => [id, title]));
    return (value: DbValue) => (Array.isArray(value) ? value : [value]).flatMap((entry) => {
      const label = typeof entry === 'string' ? byId.get(entry) : undefined;
      return label === undefined ? [] : [label];
    }).join(', ');
  }
  if (property.options) {
    const byId = new Map(property.options.map(({ id, name }) => [id, name]));
    return (value: DbValue) => (Array.isArray(value) ? value : [value])
      .map((entry) => entry === null ? '' : byId.get(String(entry)) ?? String(entry)).join(', ');
  }
  return (value: DbValue) => valueText(data, property, value);
}

const markdownText = (text: string) => text.replace(/[\\`*_{}[\]()#+!<>|~]/g, '\\$&')
  .replace(/^(\s*(?:\d+\.|-)(?=\s))/gm, (marker) => marker.replace(/[.-]$/, '\\$&'));

function markdownArchiveLink(label: string, url: string) {
  return `[${label}](<${url.replace(/[\s<>\\]/g, encodeURIComponent)}>)`;
}

type MarkdownResolvers = {
  href: (url: string) => string | undefined;
  linked: ReadonlyMap<string, (display?: 'page') => string>;
};

function markdownLink(label: string, url: string, resolve?: MarkdownResolvers['href']) {
  if (!isSafeDocumentLink(url)) return label;
  const target = url.startsWith('/') && resolve ? resolve(url) : url;
  return target ? markdownArchiveLink(label, target) : label;
}

function backticks(text: string, minimum: number) {
  let longest = minimum - 1;
  for (const [run] of text.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return '`'.repeat(longest + 1);
}

function inlineMarkdown(items: readonly InlineContent[], resolve?: MarkdownResolvers['href']): string {
  return items.map((item) => {
    if (item.type === 'mention') {
      const name = markdownText(`${item.mentionType === 'user' ? '@' : ''}${item.name}`);
      return item.mentionType === 'page' && resolve ? markdownLink(name, `/${item.id}`, resolve) : name;
    }
    let value = markdownText(item.text);
    const { code, latex, bold, italic, strikethrough, underline, link } = item.styles;
    if (code) {
      const fence = backticks(item.text, 1);
      const padding = /^\s|\s$|^`|`$/.test(item.text) ? ' ' : '';
      value = `${fence}${padding}${item.text}${padding}${fence}`;
    } else if (latex && !/[\r\n$]/.test(item.text)) value = `$${item.text}$`;
    else if (value.trim()) {
      const [, leading, inner, trailing] = /^(\s*)([\s\S]*?)(\s*)$/.exec(value)!;
      let styled = inner;
      if (bold) styled = `**${styled}**`;
      if (italic) styled = `_${styled}_`;
      if (strikethrough) styled = `~~${styled}~~`;
      if (underline) styled = `<u>${styled}</u>`;
      value = `${leading}${styled}${trailing}`;
    }
    return link ? markdownLink(value, link, resolve) : value;
  }).join('');
}

function blocksMarkdown(blocks: readonly Block[], resolvers?: MarkdownResolvers): string {
  return blocks.map((block) => {
    const children = blocksMarkdown(block.children, resolvers);
    const body = inlineMarkdown(block.content, resolvers?.href);
    const raw = () => block.content.map((item) => item.type === 'text' ? item.text : item.name).join('');
    const list = block.type === 'numberedListItem' ? '1. '
      : block.type === 'bulletListItem' ? '- '
      : block.type === 'checkListItem' ? `- [${block.props.checked ? 'x' : ' '}] ` : '';
    if (list) {
      const indent = ' '.repeat(block.type === 'numberedListItem' ? 3 : 2);
      const text = list + body.replace(/\n/g, `\n${indent}`);
      return children ? `${text}\n${children.split('\n').map((line) => line ? indent + line : '').join('\n')}` : text;
    }
    let line = body;
    switch (block.type) {
      case 'heading': line = `${'#'.repeat(block.props.level ?? 1)} ${body}`; break;
      case 'quote': line = body.split('\n').map((value) => `> ${value}`).join('\n'); break;
      case 'codeBlock': {
        const text = raw(), fence = backticks(text, 3);
        const language = /^[a-z\d_+-]+$/i.test(block.props.language ?? '') ? block.props.language : '';
        line = `${fence}${language}\n${text}\n${fence}`;
        break;
      }
      case 'mathBlock': {
        const text = block.props.latex ?? raw();
        const fence = text.includes('$$') ? backticks(text, 3) : '$$';
        line = `${fence}${fence === '$$' ? '' : 'math'}\n${text}\n${fence}`;
        break;
      }
      case 'urlEmbed': line = block.props.url ? markdownLink(body || markdownText(block.props.url), block.props.url, resolvers?.href) : body; break;
      case 'linkedDatabase': line = resolvers?.linked.get(block.props.linkedViewId ?? '')?.(block.props.linkedDisplay) ?? ''; break;
    }
    return [line, children].filter(Boolean).join('\n\n');
  }).filter(Boolean).join('\n\n');
}

function documentBlocks(content: string): Block[] | undefined {
  try {
    const blocks = parseContent(content);
    return isParseError(blocks) ? undefined : blocks;
  } catch {
    return undefined;
  }
}

export function projectDatabaseExport({ data, view }: DatabaseExportData, choices?: DatabaseExportOptions['choices']) {
  const relationOptions = Object.assign(
    Object.create(null) as NonNullable<DbData['relationOptions']>, data.relationOptions,
  );
  for (const property of data.schema.properties) {
    const people = choices?.[property.id];
    if (people && personTypes.has(property.type)) relationOptions[property.id] = [...people];
  }
  const rows = subItemViewRows({ ...data, relationOptions }, view);
  const properties = viewProperties(data, view);
  const titleProperty = data.schema.properties.find(({ type }) => type === 'title');
  const formattedProperties = new Map([
    ...properties, ...(titleProperty && !properties.includes(titleProperty) ? [titleProperty] : []),
  ].map((property) => [property.id, exportValueFormatter(data, property, choices)]));
  const getCell = (row: DbRow, property: DbProperty) => {
    const value = rowValue(data, row, property), text = formattedProperties.get(property.id)!(value);
    return { text, numeric: typeof value === 'number' && Number.isFinite(value) && text === String(value) };
  };
  return { data, rows, properties, titleProperty, getCell };
}

const archiveNameKey = (name: string) => name.normalize('NFKC').toLowerCase();
const rootArchiveFolder = (stem: string) => archiveNameKey(stem) === 'assets' ? `${stem} (2)` : stem;
const documentAssetFolder = (base: string, createFolders: boolean) =>
  createFolders && archiveNameKey(base) === 'assets' ? 'assets (2)' : 'assets';

export function databaseExportArchivePaths(fallback: string, reservedName?: string) {
  const usedNames = new Map<string, Set<string>>();
  if (reservedName) usedNames.set('', new Set([archiveNameKey(reservedName)]));
  return (folder: string, title: string, extension: string) => {
    const used = usedNames.get(folder) ?? new Set<string>();
    usedNames.set(folder, used);
    const stem = databaseExportSafeName(title) || fallback;
    let name = stem, suffix = 2;
    while (used.has(archiveNameKey(name)) || used.has(archiveNameKey(`${name}.${extension}`)))
      name = `${stem} (${suffix++})`;
    used.add(archiveNameKey(name));
    used.add(archiveNameKey(`${name}.${extension}`));
    return folder ? `${folder}/${name}` : name;
  };
}

export { DATABASE_EXPORT_UPLOAD };

export function databaseExportFileUrls(value: DbValue): string[] {
  return (Array.isArray(value) ? value : [value]).filter((url): url is string => typeof url === 'string' && url !== '');
}

async function readChild({ signal, loadPage }: ArchiveOptions, id: string, parentId: string) {
  signal?.throwIfAborted();
  const page = await loadPage?.(id);
  signal?.throwIfAborted();
  return page?.id === id && page.parentId === parentId && !page.wrappedKey ? page : undefined;
}

function* walkBlocks(blocks: readonly Block[]): Iterable<Block> {
  for (const block of blocks) {
    yield block;
    yield* walkBlocks(block.children);
  }
}

function* authoredFileUrls(blocks: readonly Block[]) {
  for (const block of walkBlocks(blocks)) {
    if (block.type === 'urlEmbed' && block.props.url) yield block.props.url;
    for (const item of block.content) if (item.type === 'text' && item.styles.link) yield item.styles.link;
  }
}

function* projectionFileUrls(projection: Projection) {
  const properties = projection.properties.filter(({ type }) => type === 'file');
  for (const row of projection.rows) for (const property of properties)
    yield* databaseExportFileUrls(rowValue(projection.data, row, property));
}

function archiveAssets(
  { includeFiles = true, loadAsset, signal }: ArchiveOptions,
  allocate: ReturnType<typeof databaseExportArchivePaths>, add: AddArchiveFile, folder = 'assets',
) {
  const paths = new Map<string, { name: string; path: string } | undefined>();
  const prepare = async (urls: Iterable<string>) => {
    if (!includeFiles || !loadAsset) return;
    const inputs = [...new Set([...urls].filter((url) => DATABASE_EXPORT_UPLOAD.test(url) && !paths.has(url)))];
    for (let index = 0; index < inputs.length; index += 8) {
      signal?.throwIfAborted();
      const group = inputs.slice(index, index + 8);
      const loaded = await Promise.all(group.map((url) => loadAsset(url)));
      signal?.throwIfAborted();
      for (const [position, url] of group.entries()) {
        const asset = loaded[position], [, stem, suffix] = DATABASE_EXPORT_UPLOAD.exec(url)!;
        const extension = suffix!.toLowerCase();
        if (!asset) { paths.set(url, undefined); continue; }
        const sourceName = asset.name.replace(/\.[A-Za-z0-9]+$/, '') || stem!;
        const path = `${allocate(folder, sourceName, extension)}.${extension}`;
        paths.set(url, { name: path.slice(path.lastIndexOf('/') + 1), path });
        add(path, asset.bytes);
      }
    }
  };
  return { paths, prepare };
}

function archiveHref(from: string, url: string, pages: ReadonlyMap<string, string>, assets: ReturnType<typeof archiveAssets>) {
  const asset = assets.paths.get(url);
  if (asset) return exportRelativeHref(from, asset.path);
  const match = /^\/([A-Za-z0-9_-]{1,128})(#[A-Za-z0-9_-]{1,128})?$/.exec(url);
  const target = match && pages.get(match[1]!);
  return target ? exportRelativeHref(from, target) + (match?.[2] ?? '') : undefined;
}

function exportableDocumentBlocks(blocks: readonly Block[], assets: ReturnType<typeof archiveAssets>): Block[] {
  return blocks.flatMap((block) => {
    const children = exportableDocumentBlocks(block.children, assets);
    const url = block.props.url;
    if (block.type === 'urlEmbed' && url?.startsWith('/uploads/') && !assets.paths.get(url)) return children;
    return [{ ...block, children }];
  });
}

async function htmlArchive(
  options: ArchiveOptions, source: ArchiveRoot, base: string, fallback: string, add: AddArchiveFile,
) {
  const { includeSubpages, createFolders, loadLinkedView,
    includeFiles = true, choices, signal, locale = 'en', titleFallback = 'Untitled', loadComments, commentLabels } = options;
  const root = { path: `${base}.html`, title: source.title };
  const files = new Map<string, string | Uint8Array>();
  const pagePaths = new Map([[source.id, root.path]]);
  const documents: Array<() => void> = [];
  const allocate = databaseExportArchivePaths(fallback, root.path);
  const visited = new Set<string>();
  const assetFolder = source.page ? documentAssetFolder(base, createFolders) : 'assets';
  const assets = archiveAssets(options, allocate, (path, bytes) => files.set(path, bytes), assetFolder);
  type RowMetadata = (page: ArchivePage, comments: readonly Comment[], existingBlockIds?: ReadonlyMap<string, number>) => {
    html: string;
    properties: ReadonlyMap<string, ExportCommentProperty>;
  };

  const readComments = async (id: string) => {
    signal?.throwIfAborted();
    const comments = await loadComments?.(id);
    signal?.throwIfAborted();
    return comments ?? [];
  };
  const localLink = (from: ArchivePage, target: ArchivePage): ExportHtmlLink => ({
    text: target.title, href: exportRelativeHref(from.path, target.path),
  });
  const cell = (projection: Projection, row: DbRow, property: DbProperty, from: ArchivePage): ExportHtmlValue => {
    if (property.type !== 'file') return projection.getCell(row, property).text;
    if (!includeFiles) return '';
    return databaseExportFileUrls(rowValue(projection.data, row, property)).map((url) => {
      const asset = assets.paths.get(url);
      return asset ? { text: asset.name, href: exportRelativeHref(from.path, asset.path) }
        : { text: url, href: externalFileHref(url) };
    });
  };

  const linkedTables = async (blocks: readonly Block[], page: DatabaseExportPage, from: ArchivePage) => {
    const views = new Map<string, ExportHtmlLinkedView>();
    if (!loadLinkedView) return views;
    const ids = new Set<string>();
    for (const block of walkBlocks(blocks)) {
      if (block.type === 'linkedDatabase' && isLinkedViewId(block.props.linkedViewId)) ids.add(block.props.linkedViewId);
    }
    for (const id of ids) {
      signal?.throwIfAborted();
      const content = await loadLinkedView(page.id, id);
      signal?.throwIfAborted();
      if (!content) continue;
      const projection = projectDatabaseExport(content, choices);
      await assets.prepare(projectionFileUrls(projection));
      const title = projection.data.title || titleFallback;
      views.set(id, { title, sourceId: content.sourceId, table: exportHtmlTable(title,
        projection.properties.map(({ name }) => name),
        projection.rows.map((row) => projection.properties.map((property) => cell(projection, row, property, from)))) });
    }
    return views;
  };

  async function addDocument(folder: string, title: string, parent: ArchivePage | undefined, page?: DatabaseExportPage,
    metadata?: RowMetadata): Promise<ArchivePage | undefined> {
    signal?.throwIfAborted();
    if (page && visited.has(page.id)) return;
    const blocks = page ? documentBlocks(page.content) : [];
    if (!blocks) return;
    if (page) visited.add(page.id);
    const stem = parent ? allocate(folder, title, 'html') : base;
    const entry = parent ? { path: `${stem}.html`, title } : root;
    if (page) pagePaths.set(page.id, entry.path);
    files.set(entry.path, '');
    const children: ExportHtmlLink[] = [];
    const nextFolder = createFolders ? stem : '';
    for (const id of includeSubpages ? page?.childIds ?? [] : []) {
      if (visited.has(id)) continue;
      const child = await readChild(options, id, page!.id);
      if (!child) continue;
      if (child.type === 'doc') {
        const added = await addDocument(nextFolder, child.title || titleFallback, entry, child);
        if (added) children.push(localLink(entry, added));
      } else if (child.database) {
        visited.add(child.id);
        const childTitle = child.title || titleFallback;
        const childStem = allocate(nextFolder, childTitle, 'html');
        const childEntry = { path: `${childStem}.html`, title: childTitle };
        await addDatabase(projectDatabaseExport(child.database, choices), child.id, childEntry, createFolders ? childStem : '', entry);
        children.push(localLink(entry, childEntry));
      }
    }
    await assets.prepare(authoredFileUrls(blocks));
    const linked = page ? await linkedTables(blocks, page, entry) : new Map<string, ExportHtmlLinkedView>();
    const comments = page && loadComments ? await readComments(page.id) : [];
    documents.push(() => {
      const blockIds = comments.length ? new Map<string, number>() : undefined;
      const body = exportHtmlBlocks(source.page ? exportableDocumentBlocks(blocks, assets) : blocks,
        linked, (url) => archiveHref(entry.path, url, pagePaths, assets), blockIds);
      const row = metadata?.(entry, comments, blockIds);
      const discussions = exportHtmlComments(comments, { locale, labels: commentLabels, blockIds, properties: row?.properties });
      files.set(entry.path, exportHtmlDocument(title, locale,
        (row?.html ?? '') + body + exportHtmlChildLinks(children) + discussions, parent && localLink(entry, parent)));
    });
    return entry;
  }

  async function addDatabase(projection: Projection, id: string, entry: ArchivePage, folder: string, parent?: ArchivePage) {
    pagePaths.set(id, entry.path);
    files.set(entry.path, '');
    await assets.prepare(projectionFileUrls(projection));
    const tableRows: ExportHtmlValue[][] = [];
    for (let index = 0; index < projection.rows.length; index += 8) {
      signal?.throwIfAborted();
      const batch = projection.rows.slice(index, index + 8);
      const documentPages = includeSubpages
        ? await Promise.all(batch.map((row) => row.pageId ? readChild(options, row.pageId, id) : undefined)) : [];
      for (const [position, row] of batch.entries()) {
        const doc = documentPages[position];
        const title = (projection.titleProperty ? projection.getCell(row, projection.titleProperty).text : row.id) || titleFallback;
        const readable = doc?.type === 'doc' ? doc : undefined;
        const child = includeSubpages && (!row.pageId || readable) ? await addDocument(folder, title, entry, readable,
          (page, comments, existingBlockIds) => {
            const annotated = new Set(comments.flatMap((comment) => !comment.parentId && comment.propertyId ? [comment.propertyId] : []));
            const properties = new Map<string, ExportCommentProperty>();
            const entries = projection.properties.flatMap((property, index) => {
              if (property.type === 'title') return [];
              const value = cell(projection, row, property, page);
              let anchor: string | undefined;
              if (annotated.has(property.id) && supportsPropertyComments(property)) {
                if (value.length) {
                  anchor = `quilt-export-property-${index + 1}`;
                  while (existingBlockIds?.has(anchor)) anchor += '-property';
                }
                properties.set(property.id, { name: property.name, anchor });
              }
              return value.length ? [[property.name, value, anchor] as const] : [];
            });
            return { html: exportHtmlMetadata(entries), properties };
          }) : undefined;
        tableRows.push(projection.properties.map((property) => property.type === 'title' && child
          ? [localLink(entry, child)] : cell(projection, row, property, entry)));
      }
    }
    const discussions = loadComments ? exportHtmlComments(await readComments(id), { locale, labels: commentLabels }) : '';
    files.set(entry.path, exportHtmlDocument(entry.title, locale,
      exportHtmlTable(entry.title, projection.properties.map(({ name }) => name), tableRows) + discussions,
      parent && localLink(entry, parent)));
  }

  if (source.projection) {
    visited.add(source.id);
    await addDatabase(source.projection, source.id, root, createFolders ? rootArchiveFolder(base) : '');
  } else if (!await addDocument('', root.title, undefined, source.page)) {
    throw new Error('The document could not be exported.');
  }
  for (const render of documents) render();
  for (const [path, contents] of files) add(path, contents);
}

function databaseCsv({ rows, properties, getCell }: Projection,
  formatFile?: (row: DbRow, property: DbProperty) => string) {
  const csv = [properties.map(({ name }) => csvField(name)).join(',')];
  for (const row of rows) csv.push(properties.map((property) => {
    if (formatFile && property.type === 'file') return csvField(formatFile(row, property));
    const { text, numeric } = getCell(row, property);
    return csvField(text, numeric);
  }).join(','));
  return `\uFEFF${csv.join('\r\n')}\r\n`;
}

async function zipExport(base: string, signal: AbortSignal | undefined, write: (add: AddArchiveFile) => Promise<void>) {
  const entries: Zippable = Object.create(null);
  let byteLength = 22, fileCount = 0;
  await write((path, contents) => {
    const nameBytes = encoder.encode(path).length, content = typeof contents === 'string' ? encoder.encode(contents) : contents;
    byteLength += 76 + 2 * nameBytes + content.length;
    if (++fileCount > 65_535 || nameBytes > 65_535 || byteLength > 0xffffffff)
      throw new Error('The export is too large for a ZIP file.');
    entries[path] = content;
  });
  signal?.throwIfAborted();
  // STORE avoids Blob-URL workers, which are unavailable under Quilt's CSP.
  const bytes = zipSync(entries, { level: 0, mtime: new Date(1980, 0, 1) });
  return { blob: new Blob([bytes], { type: 'application/zip' }), filename: `${base}.zip` };
}

export async function exportDatabase(options: DatabaseExportOptions): Promise<{ blob: Blob; filename: string }> {
  const { data, databaseId, titleFallback = 'Untitled', includeSubpages, createFolders, choices, signal } = options;
  signal?.throwIfAborted();
  const projected = projectDatabaseExport(options, choices);
  const { rows, properties, titleProperty, getCell } = projected;
  const fallback = databaseExportSafeName(titleFallback) || 'Untitled';
  const base = databaseExportSafeName(data.title) || fallback;
  const root = { id: databaseId, title: data.title || titleFallback, projection: projected };
  return zipExport(base, signal, options.format === 'html'
    ? (add) => htmlArchive(options, root, base, fallback, add)
    : markdownArchive);

  async function markdownArchive(add: AddArchiveFile) {
    add(`${base}.csv`, databaseCsv(projected));

    if (includeSubpages) {
      const allocate = databaseExportArchivePaths(fallback), visited = new Set<string>();
      const read = async (id: string, expectedParent: string) => {
        const page = await readChild(options, id, expectedParent);
        return page?.type === 'doc' ? page : undefined;
      };
      const addPage = async (folder: string, title: string, page?: DatabaseExportPage, metadata = '') => {
        signal?.throwIfAborted();
        if (page && visited.has(page.id)) return;
        const blocks = page ? documentBlocks(page.content) : [];
        if (!blocks) return;
        if (page) visited.add(page.id);
        const path = allocate(folder, title, 'md');
        add(`${path}.md`, [
          `# ${markdownText(title.replace(/\s+/gu, ' ').trim() || titleFallback)}`, metadata, blocksMarkdown(blocks),
        ].filter(Boolean).join('\n\n') + '\n');
        for (const childId of page?.childIds ?? []) {
          if (visited.has(childId)) continue;
          const child = await read(childId, page!.id);
          if (child) await addPage(createFolders ? path : '', child.title, child);
        }
      };
      const baseFolder = createFolders ? base : '';
      for (let offset = 0; offset < rows.length; offset += 8) {
        const batch = rows.slice(offset, offset + 8);
        const pages = await Promise.all(batch.map((row) => row.pageId ? read(row.pageId, databaseId) : undefined));
        for (const [index, row] of batch.entries()) {
          const page = pages[index];
          if (row.pageId && !page) continue;
          const title = titleProperty ? getCell(row, titleProperty).text : row.id;
          const metadata = properties.flatMap((property) => {
            if (property.type === 'title') return [];
            const { text } = getCell(row, property);
            return text === '' ? [] : [`${markdownText(property.name)}: ${markdownText(text).replace(/\n/g, '\n  ')}`];
          }).join('  \n');
          await addPage(baseFolder, title || titleFallback, page, metadata);
        }
      }
    }
  }
}

async function documentMarkdownArchive(options: DocumentExportOptions, base: string, fallback: string, add: AddArchiveFile) {
  const { page, includeSubpages, createFolders, includeFiles = true, loadLinkedView, choices, signal, titleFallback = 'Untitled' } = options;
  const files = new Map<string, string | Uint8Array>();
  const renderers: Array<() => void> = [];
  const allocate = databaseExportArchivePaths(fallback, `${base}.md`);
  const paths = new Map<string, string>();
  const assets = archiveAssets(options, allocate, (path, bytes) => files.set(path, bytes), documentAssetFolder(base, createFolders));

  const linkTo = (from: ArchivePage, target: ArchivePage) =>
    markdownArchiveLink(markdownText(target.title), exportRelativeHref(from.path, target.path));
  const fileUrls = (row: DbRow, property: DbProperty, data: DbData) => includeFiles
    ? databaseExportFileUrls(rowValue(data, row, property)) : [];
  const cellFile = (from: ArchivePage, url: string) => {
    const asset = assets.paths.get(url);
    return asset ? { text: asset.name, href: exportRelativeHref(from.path, asset.path) }
      : { text: url, href: externalFileHref(url) };
  };
  const addCsv = async (entry: ArchivePage, projection: Projection) => {
    await assets.prepare(projectionFileUrls(projection));
    files.set(entry.path, databaseCsv(projection, (row, property) =>
      fileUrls(row, property, projection.data).map((url) => {
        const file = cellFile(entry, url);
        return file.href ?? file.text;
      }).join(', ')));
  };

  async function writeDocument(
    title: string, stem: string, document?: DatabaseExportPage, rowFields?: (entry: ArchivePage) => string,
  ): Promise<ArchivePage | undefined> {
    signal?.throwIfAborted();
    if (document && paths.has(document.id)) return;
    const blocks = document ? documentBlocks(document.content) : [];
    if (!blocks) return;
    const entry = { path: `${stem}.md`, title };
    if (document) paths.set(document.id, entry.path);
    files.set(entry.path, '');
    const folder = createFolders ? stem : '';
    const children: ArchivePage[] = [];
    for (const id of includeSubpages ? document?.childIds ?? [] : []) {
      if (paths.has(id)) continue;
      const child = await readChild(options, id, document!.id);
      if (!child) continue;
      const childTitle = child.title || titleFallback;
      if (child.type === 'database' && child.database) {
        children.push(await writeDatabase(child.id, childTitle, folder, projectDatabaseExport(child.database, choices)));
      } else if (child.type === 'doc') {
        const added = await writeDocument(childTitle, allocate(folder, childTitle, 'md'), child);
        if (added) children.push(added);
      }
    }
    await assets.prepare(authoredFileUrls(blocks));
    const linked = new Map<string, (display?: 'page') => string>();
    if (document && loadLinkedView) {
      const ids = new Set<string>();
      for (const block of walkBlocks(blocks)) {
        if (block.type !== 'linkedDatabase' || !isLinkedViewId(block.props.linkedViewId) || ids.has(block.props.linkedViewId)) continue;
        const linkId = block.props.linkedViewId;
        ids.add(linkId);
        signal?.throwIfAborted();
        const data = await loadLinkedView(document.id, linkId);
        signal?.throwIfAborted();
        if (!data) continue;
        const linkedTitle = data.data.title || titleFallback;
        const target = { path: `${allocate(folder, linkedTitle, 'csv')}.csv`, title: linkedTitle };
        await addCsv(target, projectDatabaseExport(data, choices));
        linked.set(linkId, (display) => {
          const path = display === 'page' && data.sourceId ? paths.get(data.sourceId) : undefined;
          return linkTo(entry, path ? { path, title: linkedTitle } : target);
        });
      }
    }
    renderers.push(() => {
      const resolvers: MarkdownResolvers = {
        href: (url) => archiveHref(entry.path, url, paths, assets), linked,
      };
      files.set(entry.path, [
        `# ${markdownText(title.replace(/\s+/gu, ' ').trim() || titleFallback)}`,
        rowFields?.(entry), blocksMarkdown(exportableDocumentBlocks(blocks, assets), resolvers),
        children.map((child) => `- ${linkTo(entry, child)}`).join('\n'),
      ].filter(Boolean).join('\n\n') + '\n');
    });
    return entry;
  }

  async function writeDatabase(id: string, title: string, folder: string, projection: Projection): Promise<ArchivePage> {
    const stem = allocate(folder, title, 'csv');
    const entry = { path: `${stem}.csv`, title };
    paths.set(id, entry.path);
    const { data, rows, properties, titleProperty, getCell } = projection;
    await addCsv(entry, projection);
    const childFolder = createFolders ? stem : '';
    for (let offset = 0; includeSubpages && offset < rows.length; offset += 8) {
      const group = rows.slice(offset, offset + 8);
      const pages = await Promise.all(group.map((row) => row.pageId ? readChild(options, row.pageId, id) : undefined));
      for (const [position, row] of group.entries()) {
        const document = pages[position];
        if (row.pageId && document?.type !== 'doc') continue;
        const title = (titleProperty ? getCell(row, titleProperty).text : row.id) || titleFallback;
        await writeDocument(title, allocate(childFolder, title, 'md'), document, (entry) => properties.flatMap((property) => {
          if (property.type === 'title') return [];
          const text = property.type === 'file' ? fileUrls(row, property, data).map((url) => {
            const file = cellFile(entry, url);
            return file.href ? markdownArchiveLink(markdownText(file.text), file.href) : markdownText(file.text);
          }).join(', ') : markdownText(getCell(row, property).text).replace(/\n/g, '\n  ');
          return text ? [`${markdownText(property.name)}: ${text}`] : [];
        }).join('  \n'));
      }
    }
    return entry;
  }

  if (!await writeDocument(page.title || titleFallback, base, page)) throw new Error('The document could not be exported.');
  for (const render of renderers) render();
  for (const [path, contents] of files) add(path, contents);
}

export async function exportDocument(options: DocumentExportOptions): Promise<{ blob: Blob; filename: string }> {
  const { page, format, signal, titleFallback = 'Untitled' } = options;
  signal?.throwIfAborted();
  if (page.type !== 'doc' || page.wrappedKey) throw new Error('The document could not be exported.');
  const fallback = databaseExportSafeName(titleFallback) || 'Untitled';
  const base = databaseExportSafeName(page.title) || fallback;
  const source = { id: page.id, title: page.title || titleFallback, page };
  return zipExport(base, signal, (add) => format === 'html'
    ? htmlArchive(options, source, base, fallback, add)
    : documentMarkdownArchive(options, base, fallback, add));
}
