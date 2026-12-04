import { normalizeCommentTextAnchor } from '../../../worker/src/lib/comment-text-anchor';
import { isDocumentBlockId } from '../../../worker/src/lib/document-blocks';
import type { Comment } from './api';
import { exportHtmlText } from './databaseExportHtml';

export interface DatabaseExportCommentLabels {
  title: string;
  page: string;
  pageResolved: string;
  inline: string;
  inlineResolved: string;
  block: string;
  excerpt: string;
  anonymous: string;
  edited: string;
}

export interface ExportCommentProperty {
  name: string;
  anchor?: string;
}

const english: DatabaseExportCommentLabels = {
  title: 'Comments', page: 'Page comments', pageResolved: 'Resolved page comments', inline: 'Inline comments',
  inlineResolved: 'Resolved inline comments', block: 'Go to block', excerpt: 'Block text', anonymous: 'Anonymous', edited: 'Edited',
};

const korean: DatabaseExportCommentLabels = {
  title: '댓글', page: '페이지 댓글', pageResolved: '해결된 페이지 댓글', inline: '인라인 댓글',
  inlineResolved: '해결된 인라인 댓글', block: '블록으로 이동', excerpt: '블록 텍스트', anonymous: '익명', edited: '편집됨',
};

interface CommentExportOptions {
  locale: string;
  labels?: Partial<DatabaseExportCommentLabels>;
  blockIds?: ReadonlyMap<string, number>;
  properties?: ReadonlyMap<string, ExportCommentProperty>;
}

function escapedLines(text: string) {
  return exportHtmlText(text).replace(/\r\n?|\n/g, '<br>');
}

export function exportHtmlComments(comments: readonly Comment[], { locale, labels: overrides, blockIds, properties }: CommentExportOptions) {
  if (!comments.length) return '';
  const ko = locale.toLowerCase().startsWith('ko');
  const labels = { ...(ko ? korean : english), ...overrides };
  const dateFormat = new Intl.DateTimeFormat(ko ? 'ko' : 'en', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  });
  const timeHtml = (stamp: number | undefined) => {
    if (stamp === undefined) return '';
    const date = new Date(stamp);
    if (!Number.isFinite(date.getTime())) return '';
    return `<time datetime="${date.toISOString()}">${exportHtmlText(dateFormat.format(date))}</time>`;
  };
  const visible = (comment: Comment) => !comment.propertyId || properties?.has(comment.propertyId);
  const replies = new Map<string, Comment[]>();
  const roots: Comment[] = [];
  const seen = new Set<string>();
  for (const comment of [...comments].sort((a, b) => a.createdAt - b.createdAt)) {
    if (!visible(comment) || seen.has(comment.id)) continue;
    seen.add(comment.id);
    if (comment.parentId) {
      const list = replies.get(comment.parentId);
      if (list) list.push(comment);
      else replies.set(comment.parentId, [comment]);
    } else roots.push(comment);
  }
  const messageHtml = (comment: Comment) => {
    const author = exportHtmlText(comment.authorName || labels.anonymous);
    const edited = timeHtml(comment.editedAt);
    return `<article data-export-comment-message><header><strong>${author}</strong> ${timeHtml(comment.createdAt)}${edited
      ? ` <span>(${exportHtmlText(labels.edited)} ${edited})</span>` : ''}</header><p>${escapedLines(comment.text)}</p></article>`;
  };
  const groups = [
    { key: 'page', title: labels.page, threads: [] as string[] },
    { key: 'page-resolved', title: labels.pageResolved, threads: [] as string[] },
    { key: 'inline', title: labels.inline, threads: [] as string[] },
    { key: 'inline-resolved', title: labels.inlineResolved, threads: [] as string[] },
  ];
  for (const root of roots) {
    const property = root.propertyId ? properties?.get(root.propertyId) : undefined;
    const range = property ? undefined : normalizeCommentTextAnchor(root.textAnchor, root.blockId);
    const block = !property && [root.blockId, ...(range?.ranges.map(({ blockId }) => blockId) ?? [])]
      .find((id): id is string => isDocumentBlockId(id) && blockIds?.get(id) === 1);
    const target = property?.name || (block ? labels.block : '');
    const anchor = property?.anchor || (block ? block : undefined);
    const context = target ? anchor
      ? `<a data-export-comment-context href="#${encodeURIComponent(anchor)}">${exportHtmlText(target)}</a>`
      : `<span data-export-comment-context>${exportHtmlText(target)}</span>` : '';
    const excerpt = range && `<blockquote data-export-comment-excerpt aria-label="${exportHtmlText(labels.excerpt)}">${range.ranges
      .map(({ quote }) => `<p>${escapedLines(quote)}</p>`).join('')}</blockquote>`;

    const messages = [...(replies.get(root.id) ?? [])];
    for (let index = 0; index < messages.length; index++)
      for (const reply of replies.get(messages[index]!.id) ?? []) messages.push(reply);
    messages.sort((a, b) => a.createdAt - b.createdAt);
    const replyList = messages.length ? `<ol>${messages.map((comment) => `<li>${messageHtml(comment)}</li>`).join('')}</ol>` : '';
    const group = (root.propertyId || root.blockId || range ? 2 : 0) + Number(root.resolved);
    groups[group]!.threads.push(`<li data-export-comment-thread data-export-comment-state="${root.resolved ? 'resolved' : 'open'}">${context}${excerpt ?? ''}${messageHtml(root)}${replyList}</li>`);
  }
  const sections = groups.filter(({ threads }) => threads.length).map(({ key, title, threads }) =>
    `<details open data-export-comment-group="${key}"><summary>${exportHtmlText(title)}</summary><ol>${threads.join('')}</ol></details>`);
  return sections.length ? `<section data-export-comments aria-label="${exportHtmlText(labels.title)}"><h2>${exportHtmlText(labels.title)}</h2>${sections.join('')}</section>` : '';
}
