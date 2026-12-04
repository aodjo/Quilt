import { zipSync, type Zippable } from 'fflate';
import type { DbData, DbProperty, DbRow, DbValue, DbView } from '../../../worker/src/lib/database-types';
import { isSafeDocumentLink } from '../../../worker/src/lib/document-blocks';
import { isLinkedViewId } from '../../../worker/src/lib/database-linked';
import { supportsPropertyComments } from '../../../worker/src/lib/database-property-comments';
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
  childIds?: readonly string[];
  database?: DatabaseExportData;
}

export interface DatabaseExportOptions extends DatabaseExportData {
  databaseId: string;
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

function markdownLink(label: string, url: string) {
  if (!isSafeDocumentLink(url)) return label;
  const target = url.replace(/[\s<>\\]/g, encodeURIComponent);
  return `[${label}](<${target}>)`;
}

function backticks(text: string, minimum: number) {
  let longest = minimum - 1;
  for (const [run] of text.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return '`'.repeat(longest + 1);
}

function inlineMarkdown(items: readonly InlineContent[]): string {
  return items.map((item) => {
    if (item.type === 'mention') return markdownText(`${item.mentionType === 'user' ? '@' : ''}${item.name}`);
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
    return link ? markdownLink(value, link) : value;
  }).join('');
}

function blocksMarkdown(blocks: readonly Block[]): string {
  return blocks.map((block) => {
    const children = blocksMarkdown(block.children);
    const body = inlineMarkdown(block.content);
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
      case 'urlEmbed': line = block.props.url ? markdownLink(body || markdownText(block.props.url), block.props.url) : body; break;
      case 'linkedDatabase': line = ''; break;
    }
    return [line, children].filter(Boolean).join('\n\n');
  }).filter(Boolean).join('\n\n');
}

function documentMarkdown(content: string) {
  try {
    const blocks = parseContent(content);
    return isParseError(blocks) ? undefined : blocksMarkdown(blocks);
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

export const DATABASE_EXPORT_UPLOAD = /^\/uploads\/([A-Za-z0-9_-]+)\.(gif|jpg|png|webp)$/i;

export function databaseExportFileUrls(value: DbValue): string[] {
  return (Array.isArray(value) ? value : [value]).filter((url): url is string => typeof url === 'string' && url !== '');
}

async function htmlArchive(
  options: DatabaseExportOptions, projected: ReturnType<typeof projectDatabaseExport>, base: string, fallback: string,
  add: (path: string, contents: string | Uint8Array) => void,
) {
  const { databaseId, includeSubpages, createFolders, loadPage, loadLinkedView, loadAsset,
    includeFiles = true, choices, signal, locale = 'en', titleFallback = 'Untitled', loadComments, commentLabels } = options;
  const root = { path: `${base}.html`, title: options.data.title || titleFallback };
  const files = new Map<string, string | Uint8Array>();
  const pagePaths = new Map([[databaseId, root.path]]);
  const documents: Array<() => void> = [];
  const allocate = databaseExportArchivePaths(fallback, root.path);
  const visited = new Set<string>([databaseId]);
  const assets = new Map<string, { name: string; path: string } | undefined>();
  type ArchivePage = typeof root;
  type RowMetadata = (page: ArchivePage, comments: readonly Comment[], existingBlockIds?: ReadonlyMap<string, number>) => {
    html: string;
    properties: ReadonlyMap<string, ExportCommentProperty>;
  };

  const readPage = async (id: string, expectedParent: string) => {
    signal?.throwIfAborted();
    const page = await loadPage?.(id);
    signal?.throwIfAborted();
    return page?.id === id && page.parentId === expectedParent ? page : undefined;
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
  const authoredPageHref = (from: ArchivePage, url: string) => {
    const match = /^\/([A-Za-z0-9_-]{1,128})(#[A-Za-z0-9_-]{1,128})?$/.exec(url);
    const target = match && pagePaths.get(match[1]!);
    return target ? exportRelativeHref(from.path, target) + (match?.[2] ?? '') : undefined;
  };
  const prepareAssets = async (projection: typeof projected) => {
    if (!includeFiles || !loadAsset) return;
    const properties = projection.properties.filter(({ type }) => type === 'file');
    if (!properties.length) return;
    const urls = new Set<string>();
    for (const row of projection.rows) for (const property of properties)
      for (const url of databaseExportFileUrls(rowValue(projection.data, row, property)))
        if (DATABASE_EXPORT_UPLOAD.test(url) && !assets.has(url)) urls.add(url);
    const inputs = [...urls];
    for (let index = 0; index < inputs.length; index += 8) {
      signal?.throwIfAborted();
      const group = inputs.slice(index, index + 8);
      const loaded = await Promise.all(group.map((url) => loadAsset(url)));
      signal?.throwIfAborted();
      for (const [position, url] of group.entries()) {
        const asset = loaded[position], [, stem, suffix] = DATABASE_EXPORT_UPLOAD.exec(url)!;
        const extension = suffix!.toLowerCase();
        const sourceName = asset?.name.replace(/\.[A-Za-z0-9]+$/, '') || stem!;
        if (!asset) { assets.set(url, undefined); continue; }
        const path = `${allocate('assets', sourceName, extension)}.${extension}`;
        assets.set(url, { name: path.slice(path.lastIndexOf('/') + 1), path });
        files.set(path, asset.bytes);
      }
    }
  };
  const cell = (projection: typeof projected, row: DbRow, property: DbProperty, from: ArchivePage): ExportHtmlValue => {
    if (property.type !== 'file') return projection.getCell(row, property).text;
    if (!includeFiles) return '';
    return databaseExportFileUrls(rowValue(projection.data, row, property)).map((url) => {
      const asset = assets.get(url);
      return asset ? { text: asset.name, href: exportRelativeHref(from.path, asset.path) }
        : { text: url, href: externalFileHref(url) };
    });
  };

  const linkedTables = async (blocks: readonly Block[], page: DatabaseExportPage, from: ArchivePage) => {
    const views = new Map<string, ExportHtmlLinkedView>();
    if (!loadLinkedView) return views;
    const queue = [...blocks], ids = new Set<string>();
    for (let index = 0; index < queue.length; index++) {
      const block = queue[index]!;
      if (block.type === 'linkedDatabase' && isLinkedViewId(block.props.linkedViewId)) ids.add(block.props.linkedViewId);
      for (const child of block.children) queue.push(child);
    }
    for (const id of ids) {
      signal?.throwIfAborted();
      const content = await loadLinkedView(page.id, id);
      signal?.throwIfAborted();
      if (!content) continue;
      const projection = projectDatabaseExport(content, choices);
      await prepareAssets(projection);
      const title = projection.data.title || titleFallback;
      views.set(id, { title, sourceId: content.sourceId, table: exportHtmlTable(title,
        projection.properties.map(({ name }) => name),
        projection.rows.map((row) => projection.properties.map((property) => cell(projection, row, property, from)))) });
    }
    return views;
  };

  async function addDocument(folder: string, title: string, parent: ArchivePage, page?: DatabaseExportPage,
    metadata?: RowMetadata): Promise<ArchivePage | undefined> {
    signal?.throwIfAborted();
    if (page && visited.has(page.id)) return;
    let blocks: Block[] = [];
    if (page) {
      try { blocks = parseContent(page.content); } catch { return; }
      if (isParseError(blocks)) return;
      visited.add(page.id);
    }
    const stem = allocate(folder, title, 'html'), entry = { path: `${stem}.html`, title };
    if (page) pagePaths.set(page.id, entry.path);
    files.set(entry.path, '');
    const children: ExportHtmlLink[] = [];
    const nextFolder = createFolders ? stem : '';
    for (const id of page?.childIds ?? []) {
      if (visited.has(id)) continue;
      const child = await readPage(id, page!.id);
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
    const linked = page ? await linkedTables(blocks, page, entry) : new Map<string, ExportHtmlLinkedView>();
    const comments = page && loadComments ? await readComments(page.id) : [];
    documents.push(() => {
      const blockIds = comments.length ? new Map<string, number>() : undefined;
      const body = exportHtmlBlocks(blocks, linked, (url) => authoredPageHref(entry, url), blockIds);
      const row = metadata?.(entry, comments, blockIds);
      const discussions = exportHtmlComments(comments, { locale, labels: commentLabels, blockIds, properties: row?.properties });
      files.set(entry.path, exportHtmlDocument(title, locale,
        (row?.html ?? '') + body + exportHtmlChildLinks(children) + discussions, localLink(entry, parent)));
    });
    return entry;
  }

  async function addDatabase(projection: typeof projected, id: string, entry: ArchivePage, folder: string, parent?: ArchivePage) {
    pagePaths.set(id, entry.path);
    files.set(entry.path, '');
    await prepareAssets(projection);
    const tableRows: ExportHtmlValue[][] = [];
    for (let index = 0; index < projection.rows.length; index += 8) {
      signal?.throwIfAborted();
      const batch = projection.rows.slice(index, index + 8);
      const documentPages = includeSubpages
        ? await Promise.all(batch.map((row) => row.pageId ? readPage(row.pageId, id) : undefined)) : [];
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

  const rootFolder = createFolders ? (archiveNameKey(base) === 'assets' ? `${base} (2)` : base) : '';
  await addDatabase(projected, databaseId, root, rootFolder);
  for (const render of documents) render();
  for (const [path, contents] of files) add(path, contents);
}

export async function exportDatabase(options: DatabaseExportOptions): Promise<{ blob: Blob; filename: string }> {
  const { data, databaseId, titleFallback = 'Untitled', includeSubpages, createFolders, loadPage, choices, signal } = options;
  signal?.throwIfAborted();
  const projected = projectDatabaseExport(options, choices);
  const { rows, properties, titleProperty, getCell } = projected;
  const fallback = databaseExportSafeName(titleFallback) || 'Untitled';
  const base = databaseExportSafeName(data.title) || fallback;
  const entries: Zippable = Object.create(null);
  let byteLength = 22, fileCount = 0;
  const add = (path: string, contents: string | Uint8Array) => {
    const nameBytes = encoder.encode(path).length, content = typeof contents === 'string' ? encoder.encode(contents) : contents;
    byteLength += 76 + 2 * nameBytes + content.length;
    if (++fileCount > 65_535 || nameBytes > 65_535 || byteLength > 0xffffffff)
      throw new Error('The export is too large for a ZIP file.');
    entries[path] = content;
  };
  if (options.format === 'html') await htmlArchive(options, projected, base, fallback, add);
  else await markdownArchive();
  signal?.throwIfAborted();
  // STORE avoids Blob-URL workers, which are unavailable under Quilt's CSP.
  const bytes = zipSync(entries, { level: 0, mtime: new Date(1980, 0, 1) });
  return { blob: new Blob([bytes], { type: 'application/zip' }), filename: `${base}.zip` };

  async function markdownArchive() {
    const csv = [properties.map(({ name }) => csvField(name)).join(',')];
    for (const row of rows) csv.push(properties.map((property) => {
      const { text, numeric } = getCell(row, property);
      return csvField(text, numeric);
    }).join(','));
    add(`${base}.csv`, `\uFEFF${csv.join('\r\n')}\r\n`);

    if (includeSubpages) {
      const allocate = databaseExportArchivePaths(fallback), visited = new Set<string>();
      const read = async (id: string, expectedParent: string) => {
        signal?.throwIfAborted();
        const page = await loadPage?.(id);
        signal?.throwIfAborted();
        return page?.id === id && page.type === 'doc' && page.parentId === expectedParent ? page : undefined;
      };
      const addPage = async (folder: string, title: string, page?: DatabaseExportPage, metadata = '') => {
        signal?.throwIfAborted();
        if (page && visited.has(page.id)) return;
        const content = page ? documentMarkdown(page.content) : '';
        if (content === undefined) return;
        if (page) visited.add(page.id);
        const path = allocate(folder, title, 'md');
        add(`${path}.md`, [
          `# ${markdownText(title.replace(/\s+/gu, ' ').trim() || titleFallback)}`, metadata, content,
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
