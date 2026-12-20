import { useContext, useEffect, type RefObject } from 'react';
import type { CommentTextRange } from '../../lib/api';
import type { CollaborationClient } from '../../lib/editor/collaboration';
import { commentTextSurfaces, resolveCommentTextRange } from '../../lib/editor/commentTextSelection';
import { COMMENT_LOCATION_EVENT, type CommentLocationDetail } from './commentLocation';
import { RowCommentContext } from './rowCommentContext';

const savedRanges = new Map<HTMLElement, Range[]>();
const draftRanges = new Map<HTMLElement, Range[]>();
const jumpRanges = new Map<HTMLElement, Range[]>();
const documentBodies = new Map<HTMLElement, string>();
const editorBody = '.quilt-editor, .document-readonly';
const jumpDuration = 2500;

function updateTextHighlights(name: string, documentRanges: Map<HTMLElement, Range[]>, priority = 0) {
  if (typeof Highlight === 'undefined' || !globalThis.CSS?.highlights) return;
  const highlight = new Highlight();
  highlight.priority = priority;
  for (const ranges of documentRanges.values()) {
    for (const range of ranges) highlight.add(range);
  }
  if (highlight.size) CSS.highlights.set(name, highlight);
  else CSS.highlights.delete(name);
}

function activeBody(pageId: string) {
  let match: HTMLElement | undefined;
  let priority = -1;
  for (const [body, id] of documentBodies) {
    if (id !== pageId || !body.isConnected || body.closest('[hidden], [inert]') || !body.getClientRects().length) continue;
    const score = (body.closest('.qdb-row-detail') ? 2 : 0) + (body.contains(document.activeElement) ? 1 : 0);
    if (score >= priority) {
      match = body;
      priority = score;
    }
  }
  return match;
}

function scrollToCommentLine(element: Element, rect: DOMRect, behavior: ScrollBehavior) {
  let y = rect.top + rect.height / 2;
  // Project the inner scroll's effect before centering in the outer scrollports.
  for (let parent: Element | null = element; parent; parent = parent.parentElement) {
    const viewport = parent === document.scrollingElement;
    if (!viewport && (!/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY) || !parent.clientHeight))
      continue;
    const height = viewport ? window.innerHeight : parent.clientHeight;
    const max = Math.max(0, parent.scrollHeight - height);
    if (!max) continue;
    const center = height / 2 + (viewport ? 0 : parent.getBoundingClientRect().top + parent.clientTop);
    const scroll = parent.scrollTop;
    const top = Math.max(0, Math.min(max, scroll + y - center));
    if (top === scroll) continue;
    parent.scrollTo({ top, behavior });
    y -= top - scroll;
  }
}

function findBlock(body: HTMLElement, blockId: string) {
  return Array.from(body.querySelectorAll<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"]`))
    .find((block) => block.closest(editorBody) === body && block.getClientRects().length > 0);
}

export function RowTextCommentHighlights({ rootRef, collaboration }: {
  rootRef: RefObject<HTMLElement | null>;
  collaboration?: CollaborationClient | null;
}) {
  const context = useContext(RowCommentContext);
  const pageId = context?.pageId;
  const textRoots = context?.textRoots;
  const draftTextAnchor = context?.draftTextAnchor;
  useEffect(() => {
    const body = rootRef.current;
    if (!body || !pageId) return;
    documentBodies.set(body, pageId);
    let frame = 0;
    let timer = 0;
    let marked: HTMLElement[] = [];
    const clearJump = () => {
      window.clearTimeout(timer);
      for (const block of marked) delete block.dataset.rowCommentJump;
      marked = [];
      if (jumpRanges.delete(body)) updateTextHighlights('quilt-comment-jump', jumpRanges, 2);
    };
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent<CommentLocationDetail>).detail;
      if (detail?.pageId !== pageId) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        clearJump();
        if (activeBody(pageId) !== body) return;
        const comment = detail.root;
        const anchors = comment.textAnchor?.ranges ?? [];
        const surfaces = anchors.length ? commentTextSurfaces(body) : undefined;
        const live = anchors.flatMap((anchor) => {
          const surface = surfaces?.get(anchor.blockId);
          const block = surface?.closest<HTMLElement>('[data-block-id]');
          if (!surface || !block || block.closest(editorBody) !== body) return [];
          const range = resolveCommentTextRange(surface, anchor, collaboration);
          const rect = range && Array.from(range.getClientRects()).find(({ width, height }) => width > 0 && height > 0);
          return range && rect ? [{ surface, block, range, rect }] : [];
        });
        const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
        if (live.length) {
          marked = [...new Set(live.map(({ block }) => block))];
          const canHighlight = typeof Highlight !== 'undefined' && !!globalThis.CSS?.highlights;
          for (const block of marked) block.dataset.rowCommentJump = canHighlight ? 'text' : 'block';
          if (canHighlight) {
            jumpRanges.set(body, live.map(({ range }) => range));
            updateTextHighlights('quilt-comment-jump', jumpRanges, 2);
          }
          const { surface, rect } = live[0];
          scrollToCommentLine(surface, rect, behavior);
        } else {
          const blockIds = [...anchors.map(({ blockId }) => blockId), comment.blockId];
          const block = blockIds.map((id) => id ? findBlock(body, id) : undefined).find(Boolean);
          if (!block) return;
          block.dataset.rowCommentJump = 'block';
          marked = [block];
          const { left, top, width } = block.getBoundingClientRect();
          scrollToCommentLine(block, new DOMRect(left, top, width, 0), behavior);
        }
        timer = window.setTimeout(clearJump, jumpDuration);
      });
    };
    document.addEventListener(COMMENT_LOCATION_EVENT, reveal);
    return () => {
      document.removeEventListener(COMMENT_LOCATION_EVENT, reveal);
      documentBodies.delete(body);
      cancelAnimationFrame(frame);
      clearJump();
    };
  }, [rootRef, pageId, collaboration]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || (!textRoots?.length && !draftTextAnchor)) return;
    let painted = new Set<HTMLElement>();
    let frame = 0;
    const updateHighlights = () => {
      updateTextHighlights('quilt-comment-text', savedRanges);
      updateTextHighlights('quilt-comment-draft', draftRanges, 1);
    };
    const paint = () => {
      frame = 0;
      const surfaces = commentTextSurfaces(root);
      const hits = new Map<HTMLElement, number>();
      const collect = (anchors: readonly CommentTextRange[], count: boolean) => {
        const ranges: Range[] = [];
        for (const anchor of anchors) {
          const surface = surfaces.get(anchor.blockId);
          const range = surface && resolveCommentTextRange(surface, anchor, collaboration);
          if (!range) continue;
          ranges.push(range);
          const block = count && surface?.closest<HTMLElement>('[data-block-id]');
          if (block) hits.set(block, (hits.get(block) ?? 0) + 1);
        }
        return ranges;
      };
      const saved = collect(textRoots?.flatMap(({ textAnchor }) => textAnchor?.ranges ?? []) ?? [], true);
      const draft = collect(draftTextAnchor?.ranges ?? [], false);
      for (const block of painted) {
        if (!hits.has(block)) delete block.dataset.rowTextCommentCount;
      }
      for (const [block, count] of hits)
        block.dataset.rowTextCommentCount = String(count);
      painted = new Set(hits.keys());
      if (saved.length) savedRanges.set(root, saved);
      else savedRanges.delete(root);
      if (draft.length) draftRanges.set(root, draft);
      else draftRanges.delete(root);
      updateHighlights();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    const unsubscribe = collaboration?.subscribe(schedule);
    schedule();
    return () => {
      observer.disconnect();
      unsubscribe?.();
      cancelAnimationFrame(frame);
      for (const block of painted) delete block.dataset.rowTextCommentCount;
      savedRanges.delete(root);
      draftRanges.delete(root);
      updateHighlights();
    };
  }, [rootRef, textRoots, draftTextAnchor, collaboration]);
  return null;
}
