import { isDocumentBlockId, isSafeDocumentLink } from '../../../worker/src/lib/document-blocks';
import type { Block, InlineContent } from './editor/block-types';

export interface ExportHtmlLink {
  text: string;
  href?: string;
}

export type ExportHtmlValue = string | readonly ExportHtmlLink[];

export interface ExportHtmlLinkedView {
  title: string;
  table: string;
  sourceId?: string;
}

const htmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escaped = (text: string) => text.replace(/[&<>"']/g, (character) => htmlEntities[character]);
export { escaped as exportHtmlText };

type InternalHref = (url: string) => string | undefined;

function authoredHref(url: string, resolveInternal?: InternalHref) {
  if (!isSafeDocumentLink(url)) return;
  if (url.startsWith('#')) return isDocumentBlockId(url.slice(1)) ? url : undefined;
  if (/^(?:https?:\/\/|mailto:)/i.test(url)) return url;
  if (url.startsWith('/')) return resolveInternal?.(url);
}

function linkHtml(text: string, href?: string) {
  return href ? `<a href="${escaped(href)}" rel="noreferrer">${text}</a>` : text;
}

export function externalFileHref(url: string) {
  return /^https?:\/\//i.test(url) ? authoredHref(url) : undefined;
}

export function exportRelativeHref(from: string, target: string) {
  const parent = from.split('/').slice(0, -1), path = target.split('/');
  let common = 0;
  while (common < parent.length && parent[common] === path[common]) common++;
  return '../'.repeat(parent.length - common) + path.slice(common).map(encodeURIComponent).join('/');
}

function valueHtml(value: ExportHtmlValue) {
  return typeof value === 'string' ? escaped(value) : value.map(({ text, href }) => linkHtml(escaped(text), href)).join(', ');
}

export function exportHtmlTable(title: string, headings: readonly string[], rows: ReadonlyArray<readonly ExportHtmlValue[]>) {
  const headers = headings.map((name) => `<th scope="col">${escaped(name)}</th>`).join('');
  const body = rows.map((row) => `<tr>${row.map((value) => `<td>${valueHtml(value)}</td>`).join('')}</tr>`).join('\n');
  return `<div class="table-wrap"><table aria-label="${escaped(title)}"><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export function exportHtmlMetadata(entries: ReadonlyArray<readonly [string, ExportHtmlValue, string?]>) {
  if (!entries.length) return '';
  return `<dl>${entries.map(([key, value, id]) => `<dt${id ? ` id="${escaped(id)}"` : ''}>${escaped(key)}</dt><dd>${valueHtml(value)}</dd>`).join('')}</dl>`;
}

export function exportHtmlChildLinks(links: readonly ExportHtmlLink[]) {
  if (!links.length) return '';
  return `<ul class="subpages">${links.map(({ text, href }) => `<li>${linkHtml(escaped(text), href)}</li>`).join('')}</ul>`;
}

function renderInline(content: readonly InlineContent[], resolveInternal?: InternalHref) {
  return content.map((item) => {
    if (item.type === 'mention') return item.mentionType === 'user' ? escaped(`@${item.name}`)
      : linkHtml(escaped(item.name), resolveInternal?.(`/${item.id}`));
    let text = escaped(item.text).replace(/\r\n?|\n/g, '<br>');
    const { bold, italic, underline, strikethrough, code, latex, link } = item.styles;
    if (latex || code) text = `<code>${text}</code>`;
    if (bold) text = `<strong>${text}</strong>`;
    if (italic) text = `<em>${text}</em>`;
    if (underline) text = `<u>${text}</u>`;
    if (strikethrough) text = `<s>${text}</s>`;
    return link ? linkHtml(text, authoredHref(link, resolveInternal)) : text;
  }).join('');
}

const listKinds = new Set<Block['type']>(['bulletListItem', 'numberedListItem', 'checkListItem']);
const blockId = (block: Block) => isDocumentBlockId(block.id) ? ` id="${escaped(block.id)}"` : '';

export function exportHtmlBlocks(blocks: readonly Block[], linkedViews: ReadonlyMap<string, ExportHtmlLinkedView>,
  resolveInternal?: InternalHref, renderedIds?: Map<string, number>): string {
  const rendered: string[] = [];
  const remember = (block: Block, id: string) => {
    if (id && renderedIds) renderedIds.set(block.id, (renderedIds.get(block.id) ?? 0) + 1);
  };
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (listKinds.has(block.type)) {
      const type = block.type;
      const tag = type === 'numberedListItem' ? 'ol' : 'ul';
      const tasks = type === 'checkListItem';
      const items: string[] = [];
      for (; index < blocks.length && blocks[index]!.type === type; index++) {
        const item = blocks[index]!;
        const text = renderInline(item.content, resolveInternal);
        const value = tasks ? `<label><input type="checkbox" disabled${item.props.checked ? ' checked' : ''}> ${text}</label>` : text;
        const id = blockId(item);
        remember(item, id);
        items.push(`<li${id}>${value}${exportHtmlBlocks(item.children, linkedViews, resolveInternal, renderedIds)}</li>`);
      }
      index--;
      rendered.push(`<${tag}${tasks ? ' class="tasks"' : ''}>${items.join('')}</${tag}>`);
      continue;
    }
    const id = blockId(block), text = renderInline(block.content, resolveInternal);
    const raw = () => escaped(block.content.map((item) => item.type === 'text' ? item.text : item.name).join(''));
    const children = exportHtmlBlocks(block.children, linkedViews, resolveInternal, renderedIds);
    let value: string;
    switch (block.type) {
      case 'heading': {
        const level = block.props.level === 4 ? 'h5' : block.props.level === 3 ? 'h4' : block.props.level === 2 ? 'h3' : 'h2';
        value = `<${level}${id}>${text}</${level}>`;
        break;
      }
      case 'toggle':
        remember(block, id);
        rendered.push(`<details${id} open><summary>${text}</summary>${children}</details>`);
        continue;
      case 'quote': remember(block, id); rendered.push(`<blockquote${id}><p>${text}</p>${children}</blockquote>`); continue;
      case 'codeBlock': value = `<pre${id}><code>${raw()}</code></pre>`; break;
      case 'mathBlock': value = `<pre${id}><code>${block.props.latex ? escaped(block.props.latex) : raw()}</code></pre>`; break;
      case 'urlEmbed': {
        const url = block.props.url;
        value = `<p${id}>${url ? linkHtml(text || escaped(url), authoredHref(url, resolveInternal)) : text}</p>`;
        break;
      }
      case 'linkedDatabase': {
        const linked = block.props.linkedViewId && linkedViews.get(block.props.linkedViewId);
        const href = linked && block.props.linkedDisplay === 'page' && linked.sourceId
          ? resolveInternal?.(`/${linked.sourceId}`) : undefined;
        value = !linked ? '' : href ? `<p${id}>${linkHtml(escaped(linked.title), href)}</p>`
          : `<section${id}>${linked.table}</section>`;
        break;
      }
      default: value = `<p${id}>${text}</p>`;
    }
    if (value) remember(block, id);
    rendered.push(value, children);
  }
  return rendered.join('');
}

export function exportHtmlDocument(title: string, locale: string, content: string, parent?: ExportHtmlLink) {
  const lang = locale || 'en';
  const navigation = parent ? `<nav>${linkHtml(escaped(parent.text), parent.href)}</nav>` : '';
  return `<!doctype html>
<html lang="${escaped(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escaped(title)}</title>
<style>
:root{color-scheme:light dark}body{font:16px/1.6 system-ui,sans-serif;margin:0 auto;padding:2rem;max-width:64rem}nav{margin-bottom:1rem}h1,h2,h3,h4{line-height:1.25;overflow-wrap:anywhere}p,li,dd{overflow-wrap:anywhere}a{color:LinkText}dt{font-weight:600}dd{margin:0 0 .6rem;white-space:pre-wrap}.table-wrap,pre{overflow:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid GrayText;padding:.4rem .65rem;text-align:start;vertical-align:top;white-space:pre-wrap;overflow-wrap:anywhere}th{font-weight:600}blockquote{margin-inline:0;padding-inline-start:1rem;border-inline-start:3px solid GrayText}code{font-family:ui-monospace,monospace}pre{padding:.8rem;border:1px solid GrayText;tab-size:2}.tasks{list-style:none;padding-inline-start:1.3rem}.subpages{margin-top:2rem}
</style></head><body>${navigation}<main><h1>${escaped(title)}</h1>${content}</main></body></html>\n`;
}
