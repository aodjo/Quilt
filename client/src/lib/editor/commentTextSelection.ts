import type { CommentTextAnchor, CommentTextRange } from '../../../../worker/src/lib/comment-text-anchor';
import type { CollaborationClient } from './collaboration';

const SURFACE = '.quilt-editable,[data-row-comment-text-surface]';
const ATOM = '.quilt-mention,.quilt-inline-latex,br';
const EMBED = '\uFFFC';

type RangePoint = { node: Node; offset: number };
interface TextRun {
  value: string;
  before: RangePoint;
  after: RangePoint;
  text: boolean;
}

export function commentTextSurfaces(root: HTMLElement) {
  const byBlock = new Map<string, HTMLElement>();
  const ambiguous = new Set<string>();
  for (const surface of root.querySelectorAll<HTMLElement>(SURFACE)) {
    if (root.matches('.quilt-editor,.document-readonly') &&
        surface.closest('.quilt-editor,.document-readonly') !== root) continue;
    const block = surface.closest<HTMLElement>('[data-block-id]');
    const id = block?.dataset.blockId;
    if (!id || !block || !root.contains(block)) continue;
    if (byBlock.has(id)) ambiguous.add(id);
    else byBlock.set(id, surface);
  }
  for (const id of ambiguous) byBlock.delete(id);
  return byBlock;
}

function collectTextRuns(root: Node): TextRun[] {
  const result: TextRun[] = [];
  const visit = (parent: Node) => {
    parent.childNodes.forEach((node, index) => {
      if (node instanceof Text) {
        if (node.length) result.push({
          value: node.data,
          before: { node, offset: 0 },
          after: { node, offset: node.length },
          text: true,
        });
        return;
      }
      if (!(node instanceof HTMLElement)) return;
      if (node.matches(ATOM)) {
        const value = node.matches('.quilt-mention') ? EMBED
          : node.matches('br') ? '\n' : node.dataset.latex ?? node.textContent ?? '';
        if (value) result.push({
          value,
          before: { node: parent, offset: index },
          after: { node: parent, offset: index + 1 },
          text: false,
        });
        return;
      }
      visit(node);
    });
  };
  visit(root);
  return result;
}

function blockOffset(surface: HTMLElement, node: Node, offset: number, edge: 'start' | 'end') {
  const element = node instanceof Element ? node : node.parentElement;
  const atom = element?.closest(ATOM);
  if (atom?.parentNode && surface.contains(atom)) {
    node = atom.parentNode;
    offset = Array.prototype.indexOf.call(node.childNodes, atom) + (edge === 'end' ? 1 : 0);
  }
  const prefix = document.createRange();
  prefix.setStart(surface, 0);
  prefix.setEnd(node, offset);
  return collectTextRuns(prefix.cloneContents()).reduce((total, run) => total + run.value.length, 0);
}

export function captureCommentTextAnchor(
  range: Range,
  root: HTMLElement,
  collaboration?: CollaborationClient | null,
): CommentTextAnchor | undefined {
  if (range.collapsed || !root.contains(range.startContainer) || !root.contains(range.endContainer))
    return undefined;
  const ranges: CommentTextRange[] = [];
  let size = 0;
  for (const [blockId, surface] of commentTextSurfaces(root)) {
    if (!range.intersectsNode(surface)) continue;
    const text = collectTextRuns(surface).map((run) => run.value).join('');
    const start = surface.contains(range.startContainer) ? blockOffset(surface, range.startContainer, range.startOffset, 'start') : 0;
    const end = surface.contains(range.endContainer) ? blockOffset(surface, range.endContainer, range.endOffset, 'end') : text.length;
    const quote = text.slice(start, end);
    if (!quote.trim()) continue;
    size += quote.length;
    if (ranges.length >= 32 || size > 12000) return undefined;
    ranges.push({
      blockId,
      start,
      end,
      quote,
      prefix: text.slice(Math.max(0, start - 32), start),
      suffix: text.slice(end, end + 32),
      ...collaboration?.captureCommentRange(blockId, start, end, text),
    });
  }
  return ranges.length ? { ranges } : undefined;
}

function locateQuote(text: string, anchor: CommentTextRange) {
  if (!anchor.quote) return undefined;
  let best: { start: number; score: number } | undefined;
  let tied = false;
  for (let at = text.indexOf(anchor.quote); at >= 0; at = text.indexOf(anchor.quote, at + 1)) {
    const prefix = anchor.prefix ?? '', suffix = anchor.suffix ?? '';
    const before = prefix && at >= prefix.length && text.startsWith(prefix, at - prefix.length) ? prefix.length : 0;
    const after = suffix && text.startsWith(suffix, at + anchor.quote.length) ? suffix.length : 0;
    const score = before + after;
    if (!best || score > best.score) {
      best = { start: at, score };
      tied = false;
    } else if (score === best.score) tied = true;
  }
  if (!best || tied || (!best.score && best.start !== anchor.start && (anchor.prefix || anchor.suffix)))
    return undefined;
  return { start: best.start, end: best.start + anchor.quote.length };
}

function pointAt(runs: TextRun[], offset: number, edge: 'start' | 'end'): RangePoint | undefined {
  let index = 0;
  for (const run of runs) {
    const end = index + run.value.length;
    if (offset < end || (edge === 'end' && offset === end)) {
      if (run.text) return { node: run.before.node, offset: offset - index };
      return edge === 'start' ? run.before : run.after;
    }
    index = end;
  }
}

export function resolveCommentTextRange(
  surface: HTMLElement,
  anchor: CommentTextRange,
  collaboration?: CollaborationClient | null,
): Range | undefined {
  const runs = collectTextRuns(surface);
  const text = runs.map((run) => run.value).join('');
  const relative = anchor.relativeStart && anchor.relativeEnd
    ? collaboration?.resolveCommentRange(anchor.blockId, anchor.relativeStart, anchor.relativeEnd, text)
    : undefined;
  if (relative === null) return undefined;
  const offsets = relative ?? locateQuote(text, anchor);
  if (!offsets || offsets.start < 0 || offsets.end > text.length || offsets.start >= offsets.end) return undefined;
  const start = pointAt(runs, offsets.start, 'start');
  const end = pointAt(runs, offsets.end, 'end');
  if (!start || !end) return undefined;
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}
