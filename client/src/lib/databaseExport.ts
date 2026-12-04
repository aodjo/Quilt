import { zipSync, type Zippable } from 'fflate';
import type { DbData, DbProperty, DbRow, DbValue, DbView } from '../../../worker/src/lib/database-types';
import { isSafeDocumentLink } from '../../../worker/src/lib/document-blocks';
import { subItemViewRows } from './databaseSubItems';
import { rowValue, valueText, viewProperties } from './databaseView';
import type { Block, InlineContent } from './editor/block-types';
import { isParseError, parseContent } from './editor/serialization';

export interface DatabaseExportPage {
  id: string;
  title: string;
  parentId: string | null;
  type: 'doc' | 'database';
  content: string;
  childIds?: readonly string[];
}

export interface DatabaseExportOptions {
  data: DbData;
  view: DbView;
  databaseId: string;
  titleFallback?: string;
  includeSubpages: boolean;
  createFolders: boolean;
  loadPage?: (id: string) => Promise<DatabaseExportPage | null>;
  choices?: Record<string, readonly { id: string; title: string }[]>;
  signal?: AbortSignal;
}

const encoder = new TextEncoder();
const personTypes = new Set(['person', 'created_by', 'last_edited_by']);
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i;

function safeName(name: string) {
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

export async function exportDatabase({
  data, view, databaseId, titleFallback = 'Untitled', includeSubpages, createFolders, loadPage, choices, signal,
}: DatabaseExportOptions): Promise<{ blob: Blob; filename: string }> {
  signal?.throwIfAborted();
  const relationOptions = Object.assign(
    Object.create(null) as NonNullable<DbData['relationOptions']>, data.relationOptions,
  );
  for (const property of data.schema.properties) {
    const people = choices?.[property.id];
    if (people && personTypes.has(property.type)) relationOptions[property.id] = [...people];
  }
  const rows = subItemViewRows({ ...data, relationOptions }, view);
  const properties = viewProperties(data, view);
  const fallback = safeName(titleFallback) || 'Untitled';
  const base = safeName(data.title) || fallback;
  const entries: Zippable = Object.create(null);
  let byteLength = 22, fileCount = 0;
  const add = (path: string, text: string) => {
    const nameBytes = encoder.encode(path).length, content = encoder.encode(text);
    byteLength += 76 + 2 * nameBytes + content.length;
    if (++fileCount > 65_535 || nameBytes > 65_535 || byteLength > 0xffffffff)
      throw new Error('The export is too large for a ZIP file.');
    entries[path] = content;
  };
  const titleProperty = data.schema.properties.find(({ type }) => type === 'title');
  const formattedProperties = new Map([
    ...properties, ...(titleProperty && !properties.includes(titleProperty) ? [titleProperty] : []),
  ].map((property) => [property.id, exportValueFormatter(data, property, choices)]));
  const getCell = (row: DbRow, property: DbProperty) => {
    const value = rowValue(data, row, property), text = formattedProperties.get(property.id)!(value);
    return { text, numeric: typeof value === 'number' && Number.isFinite(value) && text === String(value) };
  };
  const csv = [properties.map(({ name }) => csvField(name)).join(',')];
  for (const row of rows) csv.push(properties.map((property) => {
    const { text, numeric } = getCell(row, property);
    return csvField(text, numeric);
  }).join(','));
  add(`${base}.csv`, `\uFEFF${csv.join('\r\n')}\r\n`);

  if (includeSubpages) {
    const usedNames = new Map<string, Set<string>>(), visited = new Set<string>();
    const allocate = (folder: string, title: string) => {
      const used = usedNames.get(folder) ?? new Set<string>();
      usedNames.set(folder, used);
      const stem = safeName(title) || fallback;
      let name = stem, suffix = 2;
      while (used.has(name.normalize('NFKC').toLowerCase()) || used.has(`${name}.md`.normalize('NFKC').toLowerCase()))
        name = `${stem} (${suffix++})`;
      used.add(name.normalize('NFKC').toLowerCase());
      used.add(`${name}.md`.normalize('NFKC').toLowerCase());
      return folder ? `${folder}/${name}` : name;
    };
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
      const path = allocate(folder, title);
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
  signal?.throwIfAborted();
  // STORE avoids Blob-URL workers, which are unavailable under Quilt's CSP.
  const bytes = zipSync(entries, { level: 0, mtime: new Date(1980, 0, 1) });
  return { blob: new Blob([bytes], { type: 'application/zip' }), filename: `${base}.zip` };
}
