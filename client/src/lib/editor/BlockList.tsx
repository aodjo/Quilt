/**
 * BlockList - Renders all blocks and handles cross-block interactions.
 *
 * Key features:
 * - Cross-block text selection via mouse drag
 * - Keyboard handling for multi-block deletion
 * - Numbered list index calculation
 *
 * Cross-block selection works by:
 * 1. On mousedown, record start position and block
 * 2. On mousemove across blocks, disable contentEditable to allow native selection
 * 3. On mouseup, capture selection info and open format toolbar
 * 4. When toolbar closes, restore contentEditable state
 */
import { useRef, useCallback, useEffect } from 'react';
import { useEditorContext, type CrossBlockSelection } from './EditorContext';
import { BlockComponent } from './Block';
import { createBlock, flattenBlocks } from './utils';
import { flushSync } from 'react-dom';
import { focusBlock, focusBlockNow, getCursorOffset, textPoint } from './selection';
import { contentToText, inlineCodeRuns, splitContentAt, mergeContent } from './inline';
import type { Block, InlineContent } from './types';
import { blockKeys, convertBlock, styleShortcut } from './blockCommands';
import { lastColorStyle } from './colors';
import { isSafeDocumentLink } from '../../../../worker/src/lib/document-blocks';
import { duplicateTree, keyboardMove } from './blockTree';

/**
 * Gets caret position from screen coordinates.
 *
 * Uses browser-specific APIs to find the text node and offset at a given point.
 * Chrome/Safari use caretRangeFromPoint, Firefox uses caretPositionFromPoint.
 *
 * @param x - Screen X coordinate (clientX from mouse event)
 * @param y - Screen Y coordinate (clientY from mouse event)
 * @returns Object with node and offset, or null if no caret found at point
 */
function getCaretFromPoint(x: number, y: number): { node: Node; offset: number } | null {
  if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
  }
  if ((document as any).caretPositionFromPoint) {
    const pos = (document as any).caretPositionFromPoint(x, y);
    if (pos) return { node: pos.offsetNode, offset: pos.offset };
  }
  return null;
}

/**
 * Normalizes a caret position to a text node.
 *
 * Element nodes cause issues with Selection API (setBaseAndExtent fails),
 * so we walk the DOM tree to find the nearest text node.
 *
 * @param node - The DOM node to normalize
 * @param offset - The offset within the node
 * @param preferEnd - If true, returns last text node at end (for downward drag);
 *                    if false, returns first text node at start (for upward drag)
 * @returns Object with text node and appropriate offset
 */
function normalizeToTextNode(
  node: Node,
  offset: number,
  preferEnd: boolean,
): { node: Node; offset: number } {
  if (node.nodeType === Node.TEXT_NODE) {
    return { node, offset };
  }

  const el = node as Element;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);

  if (preferEnd) {
    let lastText: Text | null = null;
    let text: Text | null;
    while ((text = walker.nextNode() as Text | null)) {
      lastText = text;
    }
    if (lastText) {
      return { node: lastText, offset: lastText.length };
    }
  } else {
    const firstText = walker.nextNode();
    if (firstText) {
      return { node: firstText, offset: 0 };
    }
  }

  return { node, offset };
}

/**
 * Finds the block ID containing the given DOM node.
 *
 * Traverses up the DOM tree to find the closest element with data-block-id attribute.
 *
 * @param node - Any DOM node within a block
 * @returns The block ID string, or empty string if not found
 */
function findBlockId(node: Node): string {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return el?.closest('[data-block-id]')?.getAttribute('data-block-id') || '';
}

/**
 * Calculates the character offset from a container's start to a DOM position.
 *
 * Creates a range from the container start to the given node/offset and
 * returns the length of its text.
 *
 * @param container - The contentEditable container element
 * @param node - The target node
 * @param offset - The offset within the target node
 * @returns Character count from the container start, 0 if the range is invalid
 */
function getCharOffset(container: HTMLElement, node: Node, offset: number): number {
  try {
    const range = document.createRange();
    range.setStart(container, 0);
    range.setEnd(node, offset);
    return range.toString().length;
  } catch {
    return 0;
  }
}

/**
 * Attribute tagging the editables that cross-block selection turned off.
 *
 * Only tagged elements are re-enabled on restore, so inline chrome that is
 * legitimately contenteditable="false" (mention chips, inline KaTeX spans)
 * is never made editable by accident.
 */
const CE_DISABLED_ATTR = 'data-quilt-ce-disabled';

/**
 * Disables every block editable in the list so the browser can extend a
 * native selection across block boundaries.
 *
 * Each element actually flipped is tagged with CE_DISABLED_ATTR so
 * restoreEditables() can put back exactly this set.
 *
 * @param root - The block list element, or null
 */
function disableEditables(root: HTMLElement | null): void {
  root?.querySelectorAll('[contenteditable="true"]').forEach((el) => {
    el.setAttribute(CE_DISABLED_ATTR, 'true');
    el.setAttribute('contenteditable', 'false');
  });
}

/**
 * Re-enables exactly the editables that disableEditables() turned off.
 *
 * Safe to call at any time: it is a no-op when nothing is tagged.
 *
 * @param root - The block list element, or null
 */
function restoreEditables(root: HTMLElement | null): void {
  root?.querySelectorAll(`[${CE_DISABLED_ATTR}]`).forEach((el) => {
    el.setAttribute('contenteditable', 'true');
    el.removeAttribute(CE_DISABLED_ATTR);
  });
}

// Reuse the anchor's visual column through short lines. A DOM character
// offset is not a horizontal position in a proportional or mixed-size font.
function verticalPoint(editable: HTMLElement, x: number, previous: boolean) {
  const box = editable.getBoundingClientRect();
  const style = getComputedStyle(editable);
  const half = parseFloat(style.lineHeight) / 2;
  if (x >= box.right && box.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) <= half * 2 + 1) {
    return normalizeToTextNode(editable, 0, true);
  }
  const hit = getCaretFromPoint(
    Math.min(box.right - parseFloat(style.paddingRight) - 1, Math.max(box.left + parseFloat(style.paddingLeft) + 1, x)),
    previous ? box.bottom - half : box.top + half,
  );
  return hit && editable.contains(hit.node) ? hit : normalizeToTextNode(editable, 0, previous);
}

export function BlockList() {
  const { state, outline, closed, setClosed, slashMenu, mentionMenu, contextMenu, dispatch, selectedBlockIds, setSelectedBlockIds, clearSelection,
    openFormatToolbar, closeFormatToolbar, formatToolbar, undo, redo } =
    useEditorContext();
  const listRef = useRef<HTMLDivElement>(null);

  const selectionInput = useRef<HTMLTextAreaElement>(null);

  const verticalAnchor = useRef<number | null>(null);
  const clippedLine = useRef<HTMLElement | null>(null);
  // Move only at a visual line boundary. The browser handles wrapped lines,
  // normal character movement, and word/line shortcuts inside an editable.
  const navigate = (e: React.KeyboardEvent<HTMLDivElement>, editable: HTMLElement) => {
    const sel = window.getSelection();
    if (!sel?.focusNode || !sel.anchorNode || (!sel.isCollapsed && !e.shiftKey)) return;
    const previous = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
    const vertical = e.key === 'ArrowUp' || e.key === 'ArrowDown';
    const current = editable.closest<HTMLElement>('.quilt-block')!;
    const neighbor = previous ? current.previousElementSibling : current.nextElementSibling;
    const next = neighbor?.querySelector<HTMLElement>('.quilt-editable');
    if (!next) {
      const child = neighbor?.querySelector<HTMLElement>(':scope > .quilt-child-link');
      if (child && !e.shiftKey && (previous ? getCursorOffset(editable) === 0 :
          getCursorOffset(editable) === editable.textContent?.length)) {
        e.preventDefault();
        child.focus();
      }
      return;
    }
    if (next.closest('.quilt-block-list') !== listRef.current) return;

    let point = normalizeToTextNode(next, 0, previous);
    if (vertical) {
      const caret = document.createRange();
      caret.setStart(sel.focusNode, sel.focusOffset);
      caret.collapse(true);
      const rect = caret.getBoundingClientRect();
      const box = editable.getBoundingClientRect();
      const line = parseFloat(getComputedStyle(editable).lineHeight);
      if (rect.height && (previous ? rect.top - box.top : box.bottom - rect.bottom) >= line * 0.75) return;
      // Plain arrows stay at the line end after a shorter line clips the
      // caret. Shift-selection instead keeps the original horizontal anchor.
      const carryEnd = !e.shiftKey && clippedLine.current === editable;
      const x = carryEnd ? next.getBoundingClientRect().right : rect.height ? rect.left : box.left;
      verticalAnchor.current = e.shiftKey ? x : null;
      point = verticalPoint(next, x, previous);
      caret.setStart(point.node, point.offset);
      caret.collapse(true);
      const landed = caret.getBoundingClientRect();
      clippedLine.current = !e.shiftKey && (carryEnd || (landed.height && landed.left + line / 3 < x))
        && getCharOffset(next, point.node, point.offset) === next.textContent?.length ? next : null;
    } else {
      verticalAnchor.current = null;
      const offset = getCharOffset(editable, sel.focusNode, sel.focusOffset);
      if (offset !== (previous ? 0 : editable.textContent?.length)) return;
    }

    e.preventDefault();
    if (e.shiftKey) {
      const anchor = normalizeToTextNode(sel.anchorNode, sel.anchorOffset, sel.anchorOffset > 0);
      disableEditables(listRef.current);
      sel.setBaseAndExtent(anchor.node, anchor.offset, point.node, point.offset);
    } else {
      next.focus({ preventScroll: true });
      sel.collapse(point.node, point.offset);
      next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };

  const blockAnchor = useRef<string | undefined>(undefined);
  const duplicateOrigin = useRef<{
    copies: string[];
    sources: string[];
    offset?: number;
    anchor?: string;
  } | null>(null);

  const selectBlocks = useCallback((roots: Block[], anchor = roots[0]?.id) => {
    if (!roots.length) return;
    blockAnchor.current = anchor;
    const blocks = flattenBlocks(roots);
    window.getSelection()?.removeAllRanges();
    flushSync(() => {
      closeFormatToolbar();
      setSelectedBlockIds(new Set(blocks.map(block => block.id)));
    });
    // Keep clipboard text and IME input scoped to the selected subtrees.
    const input = selectionInput.current!;
    input.value = blocks.map(block => contentToText(block.content)).join('\n');
    input.focus({ preventScroll: true });
    input.select();
  }, [closeFormatToolbar, setSelectedBlockIds]);

  const selectedRoots = () => outline.rows
    .filter(({ block, parent }) => selectedBlockIds.has(block.id) && (!parent || !selectedBlockIds.has(parent.id)))
    .map(row => row.block);

  const duplicate = (roots: Block[], offset?: number) => {
    if (!roots.length) return;
    const copies = roots.map(duplicateTree);
    const source = flattenBlocks(roots);
    const last = roots[roots.length - 1];
    flushSync(() => {
      dispatch({ type: 'REPLACE_BLOCK_RANGE', ids: [last.id], blocks: [last, ...copies] });
      flattenBlocks(copies).forEach((copy, i) => {
        if (closed.has(source[i].id)) setClosed(copy.id, true);
      });
    });
    duplicateOrigin.current = {
      copies: copies.map(block => block.id),
      sources: roots.map(block => block.id),
      anchor: blockAnchor.current,
      offset,
    };
    selectBlocks(copies);
  };

  // A DOM range cannot reliably span independent editing hosts. Keep the first
  // select-all native to one block, then select whole blocks in the model.
  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.shiftKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) clippedLine.current = null;
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 ||
        slashMenu || mentionMenu || e.altKey) return;
    const target = e.target as HTMLElement;
    if (target.closest('.quilt-block-list') !== listRef.current ||
        target.closest('input, textarea, select, button')) return;
    const link = target.closest<HTMLElement>('.quilt-child-link');
    if (link) {
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.startsWith('Arrow')) {
        e.preventDefault();
        const index = outline.blocks.findIndex(block => block.id === findBlockId(link));
        const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
        const adjacent = outline.blocks[index + (back ? -1 : 1)];
        if (adjacent) focusBlockNow(adjacent.id, back ? 'end' : 'start');
      } else if (e.key === 'Escape') {
        const block = outline.blocks.find(block => block.id === findBlockId(link));
        if (block) {
          e.preventDefault();
          selectBlocks([block]);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA' && !e.shiftKey) {
        e.preventDefault();
        selectBlocks(state.blocks);
      }
      return;
    }
    const editable = target.closest<HTMLElement>('.quilt-editable');
    const selection = window.getSelection();
    if (!selection || !editable || contextMenu) return;
    const mod = e.ctrlKey || e.metaKey;
    if ((!mod && e.key === 'Escape' && selection.isCollapsed) || (mod && e.code === 'KeyD' && !e.shiftKey)) {
      const block = outline.blocks.find(block => block.id === findBlockId(editable));
      if (!block) return;
      e.preventDefault();
      if (mod) duplicate([block], getCursorOffset(editable));
      else selectBlocks([block]);
      return;
    }
    if (!e.ctrlKey && !e.metaKey && e.key.startsWith('Arrow')) return navigate(e, editable);
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || (e.code !== 'KeyA' && e.key.toLowerCase() !== 'a')) return;
    e.preventDefault();
    closeFormatToolbar();
    const range = document.createRange();
    range.selectNodeContents(editable);
    const text = range.toString();
    if (text && (selection.isCollapsed ||
        (editable.contains(selection.anchorNode) && editable.contains(selection.focusNode) &&
         selection.toString() !== text))) {
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    selectBlocks(state.blocks);
  };

  const replaceSelection = (text: string) => {
    const roots = selectedRoots();
    if (!roots.length) return;
    const replacements = text.split(/\r\n?|\n/).map(line => createBlock('paragraph', {
      content: line ? [{ type: 'text', text: line, styles: {} }] : [],
    }));
    flushSync(() => {
      dispatch({ type: 'REPLACE_BLOCK_RANGE', ids: roots.map(block => block.id), blocks: replacements });
      clearSelection();
    });
    focusBlockNow(replacements[replacements.length - 1].id, 'end');
  };

  const dragState = useRef<{
    startX: number;
    startY: number;
    startNode: Node;
    startOffset: number;
    startBlockId: string;
    crossBlock: boolean;
  } | null>(null);

  /**
   * Handles mousedown to start tracking potential cross-block selection.
   *
   * Ignores clicks on UI elements (drag handle, menus, toolbar).
   * Records the starting position for potential drag selection.
   *
   * @param e - React mouse event
   */
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement;
      if (e.button !== 0) return;
      clippedLine.current = null;
      verticalAnchor.current = null;
      if (!formatToolbar) restoreEditables(listRef.current);

      if (target.closest('.quilt-drag-handle')) return;
      if (target.closest('.quilt-format-toolbar')) return;
      if (target.closest('.quilt-context-menu')) return;
      if (target.closest('.quilt-slash-menu')) return;
      if (target.closest('.quilt-mention-menu')) return;

      if (selectedBlockIds.size > 0) {
        clearSelection();
      }

      // Clicking block chrome (marker, gutter, wrapper padding) should still focus the block.
      if (!target.closest('[contenteditable]') && !target.closest('button, a, input, textarea')) {
        const clickedBlock = target.closest('[data-block-id]');
        const clickedBlockId = clickedBlock?.getAttribute('data-block-id');
        if (clickedBlockId) {
          e.preventDefault();
          focusBlock(clickedBlockId, 'end');
          dragState.current = null;
          return;
        }

        // Clicking empty area below blocks moves cursor to end of the last block.
        if (target === listRef.current && outline.blocks.length > 0) {
          e.preventDefault();
          const last = outline.blocks[outline.blocks.length - 1];
          if (listRef.current?.querySelector(':scope > .quilt-block:last-child > .quilt-child-link')) {
            const paragraph = createBlock('paragraph');
            flushSync(() => dispatch({ type: 'INSERT_BLOCK_AFTER', afterId: last.id, block: paragraph }));
            focusBlockNow(paragraph.id, 'start');
          } else focusBlock(last.id, 'end');
          dragState.current = null;
          return;
        }
      }

      const caret = getCaretFromPoint(e.clientX, e.clientY);
      if (caret) {
        dragState.current = {
          startX: e.clientX,
          startY: e.clientY,
          startNode: caret.node,
          startOffset: caret.offset,
          startBlockId: findBlockId(caret.node),
          crossBlock: false,
        };
      }
    },
    [selectedBlockIds.size, clearSelection, outline.blocks, formatToolbar, dispatch],
  );

  /**
   * Effect: Restores contentEditable state whenever no format toolbar is open.
   *
   * During cross-block selection, contentEditable is disabled to allow native
   * selection across blocks, and it stays disabled while the toolbar is open.
   * This runs on every render where the toolbar is closed rather than only on
   * the exact open -> closed transition, so a missed transition (an exception
   * in the execCommand loop, a navigation) can never leave blocks permanently
   * read-only.
   */
  useEffect(() => {
    if (!formatToolbar) restoreEditables(listRef.current);
  }, [formatToolbar]);

  /**
   * Effect: Safety net that restores contentEditable state on unmount.
   */
  useEffect(() => {
    const list = listRef.current;
    const restoreAfterSelection = () => {
      if (dragState.current?.crossBlock || !list?.querySelector(`[${CE_DISABLED_ATTR}]`)) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !list.contains(sel.anchorNode) || !list.contains(sel.focusNode)) {
        restoreEditables(list);
      }
    };
    document.addEventListener('selectionchange', restoreAfterSelection);
    return () => {
      document.removeEventListener('selectionchange', restoreAfterSelection);
      restoreEditables(list);
    };
  }, []);

  /**
   * Effect: Handles cross-block text selection via mouse drag.
   *
   * When user drags across multiple blocks:
   * 1. Disables contentEditable on all blocks (allows native selection)
   * 2. Programmatically sets selection using setBaseAndExtent
   * 3. On mouseup, captures selection info and opens format toolbar
   */
  useEffect(() => {
    /**
     * Fallback for finding block when caret detection fails.
     * Used when mouse is in gutter area outside text content.
     *
     * @param y - Screen Y coordinate
     * @returns Block info or null
     */
    const findBlockAtY = (y: number): { blockId: string; element: HTMLElement } | null => {
      const blocks = listRef.current?.querySelectorAll('.quilt-block');
      if (!blocks) return null;

      for (const block of blocks) {
        const rect = block.getBoundingClientRect();
        if (y >= rect.top && y <= rect.bottom) {
          const blockId = block.getAttribute('data-block-id');
          if (blockId) return { blockId, element: block as HTMLElement };
        }
      }
      return null;
    };

    const handleMouseMove = (e: MouseEvent) => {
      if (e.buttons !== 1) return;
      const drag = dragState.current;
      if (!drag) return;

      let caret = getCaretFromPoint(e.clientX, e.clientY);
      let currentBlockId = caret ? findBlockId(caret.node) : '';

      // Fallback: if caret not found or blockId empty, find block by Y position
      if (!currentBlockId) {
        const blockAtY = findBlockAtY(e.clientY);
        if (blockAtY) {
          currentBlockId = blockAtY.blockId;
          // Set caret to the contenteditable's first text node
          const contentEl = blockAtY.element.querySelector('[contenteditable]');
          if (contentEl) {
            const textNode = normalizeToTextNode(contentEl, 0, false);
            caret = textNode;
          }
        }
      }

      if (!currentBlockId || currentBlockId === drag.startBlockId) return;

      // First time crossing blocks: set up cross-block mode
      if (!drag.crossBlock) {
        drag.crossBlock = true;
        listRef.current?.classList.add('cross-block-selecting');

        // Disable all contentEditables to allow cross-block selection
        disableEditables(listRef.current);
      }

      // Programmatically set selection
      const sel = window.getSelection();
      if (!sel || !caret) return;

      // Determine direction: is current block above or below start?
      const startEl = document.querySelector(`[data-block-id="${drag.startBlockId}"]`);
      const currentEl = document.querySelector(`[data-block-id="${currentBlockId}"]`);
      if (!startEl || !currentEl) return;

      const isDraggingUp = !!(
        currentEl.compareDocumentPosition(startEl) & Node.DOCUMENT_POSITION_FOLLOWING
      );

      // Normalize caret to text node
      // Up drag: prefer start of text (false), Down drag: prefer end of text (true)
      const normalizedCaret = normalizeToTextNode(caret.node, caret.offset, !isDraggingUp);

      try {
        // Use setBaseAndExtent for proper direction handling
        sel.setBaseAndExtent(
          drag.startNode,
          drag.startOffset,
          normalizedCaret.node,
          normalizedCaret.offset,
        );
      } catch (err) {
        console.error('Selection error:', err);
      }
    };

    /**
     * Calculates a character offset relative to a block's editable element.
     *
     * @param blockEl - The block wrapper element
     * @param node - The target node
     * @param offset - The offset within the target node
     * @returns Character count from the editable's start, 0 if there is none
     */
    const getBlockCharOffset = (blockEl: Element, node: Node, offset: number): number => {
      const editable = blockEl.querySelector('[contenteditable]') as HTMLElement | null;
      if (!editable) return 0;
      return getCharOffset(editable, node, offset);
    };

    const handleMouseUp = () => {
      const drag = dragState.current;
      listRef.current?.classList.remove('cross-block-selecting');

      // The toolbar takes ownership of the disabled editables when it opens;
      // in every other outcome - including a thrown error - they are restored.
      let toolbarOpened = false;

      try {
        let crossBlockSelection: CrossBlockSelection | undefined;

        if (drag?.crossBlock) {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);

            // Save selection info BEFORE restoring contentEditables
            const startBlockEl =
              range.startContainer.nodeType === Node.ELEMENT_NODE
                ? (range.startContainer as Element).closest('[data-block-id]')
                : range.startContainer.parentElement?.closest('[data-block-id]');
            const endBlockEl =
              range.endContainer.nodeType === Node.ELEMENT_NODE
                ? (range.endContainer as Element).closest('[data-block-id]')
                : range.endContainer.parentElement?.closest('[data-block-id]');

            if (startBlockEl && endBlockEl) {
              const startBlockId = startBlockEl.getAttribute('data-block-id') || '';
              const endBlockId = endBlockEl.getAttribute('data-block-id') || '';

              // Get all block IDs in selection
              const blockList = startBlockEl.closest('.quilt-block-list');
              if (blockList) {
                const allBlocks = Array.from(
                  blockList.querySelectorAll(':scope > [data-block-id]'),
                );
                const startIdx = allBlocks.indexOf(startBlockEl);
                const endIdx = allBlocks.indexOf(endBlockEl);
                const from = Math.min(startIdx, endIdx);
                const to = Math.max(startIdx, endIdx);
                const blockIds = allBlocks
                  .slice(from, to + 1)
                  .map((el) => el.getAttribute('data-block-id') || '')
                  .filter(Boolean);

                crossBlockSelection = {
                  blockIds,
                  startBlockId,
                  endBlockId,
                  startCharOffset: getBlockCharOffset(
                    startBlockEl,
                    range.startContainer,
                    range.startOffset,
                  ),
                  endCharOffset: getBlockCharOffset(
                    endBlockEl,
                    range.endContainer,
                    range.endOffset,
                  ),
                };
              }
            }

            const rect = range.getBoundingClientRect();
            if (rect.width > 0 || rect.height > 0) {
              // Keep contentEditables disabled while toolbar is open
              // They will be restored when toolbar closes
              openFormatToolbar(rect.left + rect.width / 2, rect.top - 8, crossBlockSelection);
              toolbarOpened = true;
            }
          }
        }
      } finally {
        if (!toolbarOpened) restoreEditables(listRef.current);
        dragState.current = null;
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [openFormatToolbar]);

  /**
   * Effect: Handles typing and deletion over cross-block text selection.
   *
   * When user types or presses delete with text selected across multiple blocks:
   * - Deletes intermediate blocks
   * - Merges remaining text from first and last blocks
   * - For Enter key, splits into two blocks
   * - Places cursor at appropriate position
   */
  useEffect(() => {
    const handleRange = (e: KeyboardEvent | ClipboardEvent) => {
      if (e.defaultPrevented) return;
      const key = e instanceof KeyboardEvent ? e.key : '';
      if (e instanceof KeyboardEvent && (e.isComposing || e.keyCode === 229 || e.altKey)) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

      const range = sel.getRangeAt(0);
      const startBlockId = findBlockId(range.startContainer);
      const endBlockId = findBlockId(range.endContainer);

      if (!startBlockId || !endBlockId) return;

      if (!listRef.current?.contains(range.startContainer) || !listRef.current.contains(range.endContainer)) return;
      const pasted = e.type === 'paste' && e instanceof ClipboardEvent ? e.clipboardData?.getData('text/plain') : '';
      const link = pasted && /^(https?:\/\/|mailto:)/i.test(pasted) && !/\s/.test(pasted) &&
        isSafeDocumentLink(pasted) && URL.canParse(pasted) ? pasted : undefined;
      const color = e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey) && e.shiftKey &&
        e.code === 'KeyH' ? lastColorStyle() : undefined;
      if (startBlockId === endBlockId && !link && !color) return;
      if (link || (e instanceof KeyboardEvent && (e.ctrlKey || e.metaKey))) {
        // Cross-block selections have no focused editing host. Never let Select
        // All expand into the page title, navigation or surrounding workspace.
        if (e instanceof KeyboardEvent && !e.shiftKey && (e.code === 'KeyA' || key.toLowerCase() === 'a')) {
          e.preventDefault();
          restoreEditables(listRef.current);
          selectBlocks(state.blocks);
          return;
        }
        const style = e instanceof KeyboardEvent ? color ?? styleShortcut(e.code, e.shiftKey) : link ? { link } : undefined;
        if (!style) return;
        const from = outline.blocks.findIndex(block => block.id === startBlockId);
        const to = outline.blocks.findIndex(block => block.id === endBlockId);
        const first = listRef.current.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(startBlockId)}"] .quilt-editable`);
        const last = listRef.current.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(endBlockId)}"] .quilt-editable`);
        if (!first || !last || from < 0 || to < from) return;
        if (link && outline.blocks.slice(from, to + 1).some(block =>
          ['codeBlock', 'mathBlock', 'linkedDatabase', 'urlEmbed'].includes(block.type))) return;
        e.preventDefault();
        if (link) e.stopPropagation();
        const start = getCharOffset(first, range.startContainer, range.startOffset);
        const end = getCharOffset(last, range.endContainer, range.endOffset);
        const reversed = sel.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset;
        const ids = outline.blocks.slice(from, to + 1).map(block => block.id);
        flushSync(() => dispatch({ type: 'STYLE_RANGE', ids, style, start, end }));
        const a = textPoint(first, start);
        const b = textPoint(last, end);
        if (reversed) sel.setBaseAndExtent(b.node, b.offset, a.node, a.offset);
        else sel.setBaseAndExtent(a.node, a.offset, b.node, b.offset);
        return;
      }
      if (key === 'Escape' || key.startsWith('Arrow')) {
        e.preventDefault();
        if (e instanceof KeyboardEvent && e.shiftKey && sel.focusNode && sel.anchorNode && key.startsWith('Arrow')) {
          const previous = key === 'ArrowLeft' || key === 'ArrowUp';
          if (key === 'ArrowLeft' || key === 'ArrowRight') {
            verticalAnchor.current = null;
            sel.modify('extend', previous ? 'backward' : 'forward', 'character');
          } else {
            const focus = sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode.parentElement;
            const current = focus?.closest<HTMLElement>('.quilt-editable');
            if (!current) return;
            const caret = document.createRange();
            caret.setStart(sel.focusNode, sel.focusOffset);
            caret.collapse(true);
            const rect = caret.getBoundingClientRect();
            const box = current.getBoundingClientRect();
            const line = parseFloat(getComputedStyle(current).lineHeight);
            const x = verticalAnchor.current ?? (rect.height ? rect.left : box.left);
            verticalAnchor.current = x;
            const room = previous ? rect.top - box.top : box.bottom - rect.bottom;
            if (rect.height && room >= line * 0.75) {
              const hit = getCaretFromPoint(x, (rect.top + rect.bottom) / 2 + (previous ? -line : line));
              if (hit && current.contains(hit.node)) sel.extend(hit.node, hit.offset);
            } else {
              const row = current.closest('.quilt-block');
              const neighbor = previous ? row?.previousElementSibling : row?.nextElementSibling;
              const next = neighbor?.querySelector<HTMLElement>('.quilt-editable');
              const point = next && next.closest('.quilt-block-list') === listRef.current
                ? verticalPoint(next, x, previous) : normalizeToTextNode(current, 0, !previous);
              sel.extend(point.node, point.offset);
            }
          }
          const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
          if (!anchorNode || !focusNode || findBlockId(focusNode) !== findBlockId(anchorNode)) return;
          // Back in one editing host: hand the exact range back to the browser.
          restoreEditables(listRef.current);
          closeFormatToolbar();
          const host = (anchorNode instanceof Element ? anchorNode : anchorNode.parentElement)?.closest<HTMLElement>('.quilt-editable');
          host?.focus();
          sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
          return;
        }
        const start = key === 'ArrowLeft' || key === 'ArrowUp';
        const node = start ? range.startContainer : range.endContainer;
        const offset = start ? range.startOffset : range.endOffset;
        restoreEditables(listRef.current);
        closeFormatToolbar();
        const target = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.quilt-editable');
        target?.focus();
        sel.collapse(node, offset);
        return;
      }
      if (e instanceof KeyboardEvent && key.length !== 1 && !['Enter', 'Delete', 'Backspace'].includes(key)) return;

      const startEl = listRef.current.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(startBlockId)}"] .quilt-editable`);
      const endEl = listRef.current.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(endBlockId)}"] .quilt-editable`);
      if (!startEl || !endEl) return;

      const startOffset = getCharOffset(startEl, range.startContainer, range.startOffset);
      const endOffset = getCharOffset(endEl, range.endContainer, range.endOffset);

      const startIdx = outline.blocks.findIndex((b) => b.id === startBlockId);
      const endIdx = outline.blocks.findIndex((b) => b.id === endBlockId);
      if (startIdx === -1 || endIdx === -1) return;

      const selected = outline.blocks.slice(startIdx, endIdx + 1);
      let text = key === 'Enter' ? '\n' : key.length === 1 ? key : '';
      if (e instanceof ClipboardEvent) {
        const data = e.clipboardData;
        if (!data) return;
        if (e.type === 'paste') {
          if (!data.types.includes('text/plain')) return;
          text = data.getData('text/plain');
          if (!text) return;
        } else {
          // Browser selections can include extra newlines, markers and empty-toggle prompts.
          const lines = selected.map(block => contentToText(block.content));
          lines[0] = lines[0].slice(startOffset);
          lines[lines.length - 1] = lines[lines.length - 1].slice(0, endOffset);
          data.setData('text/plain', lines.join('\n'));
          e.preventDefault();
          if (e.type === 'copy') return;
        }
      }
      e.preventDefault();
      restoreEditables(listRef.current);
      sel.removeAllRanges();
      const [prefix] = splitContentAt(selected[0].content, startOffset);
      const [, suffix] = splitContentAt(selected[selected.length - 1].content, endOffset);
      const lines = text.split(/\r\n?|\n/);
      const blocks = lines.map((line, i) => {
        const inserted: InlineContent[] = i === 0 && selected[0].type === 'codeBlock' && line
          ? [{ type: 'text', text: line, styles: {} }]
          : inlineCodeRuns(line);
        const content = mergeContent(mergeContent(i === 0 ? prefix : [], inserted), i === lines.length - 1 ? suffix : []);
        return i === 0 ? { ...selected[0], content } : createBlock('paragraph', { content });
      });
      flushSync(() => {
        closeFormatToolbar();
        dispatch({ type: 'REPLACE_VISIBLE_RANGE', ids: selected.map(block => block.id), blocks });
      });
      const last = blocks[blocks.length - 1];
      focusBlockNow(last.id, contentToText(last.content).length - contentToText(suffix).length);
    };

    const events = ['keydown', 'copy', 'cut', 'paste'] as const;
    for (const event of events) document.addEventListener(event, handleRange, event === 'paste');
    return () => {
      for (const event of events) document.removeEventListener(event, handleRange, event === 'paste');
    };
  }, [outline.blocks, dispatch, closeFormatToolbar, selectBlocks, state.blocks]);

  const updateSelected = (roots: Block[], change: (block: Block) => Block) => {
    const blocks = roots.map(change);
    if (!blocks.some((block, index) => block !== roots[index])) return;
    dispatch({ type: 'REPLACE_BLOCK_RANGE', ids: roots.map(block => block.id), blocks });
  };

  const handleSelectedKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.altKey) {
      const conversion = blockKeys[e.code];
      if (mod && !e.shiftKey && conversion) {
        e.preventDefault();
        updateSelected(selectedRoots(), block => {
          if (block.type === conversion.type && block.props.level === conversion.props?.level) return block;
          return convertBlock(block, conversion);
        });
      }
      return;
    }
    const style = mod && (e.code === 'KeyH' && e.shiftKey ? lastColorStyle() : styleShortcut(e.code, e.shiftKey));
    if (style) {
      e.preventDefault();
      dispatch({ type: 'STYLE_RANGE', ids: [...selectedBlockIds], style });
      return;
    }
    if (mod && !e.shiftKey && e.key === 'Enter') {
      e.preventDefault();
      const roots = selectedRoots();
      const task = roots.find(block => block.type === 'checkListItem');
      if (task) {
        const checked = !task.props.checked;
        updateSelected(roots, block => block.type === 'checkListItem' && !!block.props.checked !== checked
          ? { ...block, props: { ...block.props, checked } } : block);
      }
      const toggle = roots.find(block => block.type === 'toggle');
      if (toggle) {
        const collapse = !closed.has(toggle.id);
        for (const block of roots) if (block.type === 'toggle') setClosed(block.id, collapse);
      }
      return;
    }
    if ((!mod && e.key === 'Tab') || (mod && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))) {
      e.preventDefault();
      const roots = selectedRoots();
      if (!roots.length) return;
      const firstRow = outline.rows.find(row => row.block === roots[0]);
      const lastRow = outline.rows.find(row => row.block === roots[roots.length - 1]);
      if (!firstRow || !lastRow) return;
      const plan = keyboardMove(firstRow, lastRow, e.key, e.shiftKey, closed);
      if (!plan) return;
      if (plan.position === 'inside' || plan.position === 'firstChild') setClosed(plan.target.id, false);
      dispatch({ type: 'MOVE_BLOCKS', ids: roots.map(block => block.id), toId: plan.target.id, position: plan.position });
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (e.code === 'KeyA' && !e.shiftKey) {
        e.preventDefault();
        selectBlocks(state.blocks);
      } else if (e.code === 'KeyD' && !e.shiftKey) {
        e.preventDefault();
        duplicate(selectedRoots());
      } else if (e.code === 'KeyZ' || e.code === 'KeyY') {
        e.preventDefault();
        const origin = duplicateOrigin.current;
        const isRedo = e.shiftKey || e.code === 'KeyY';
        const restore = !isRedo && origin && origin.copies.every(id => selectedBlockIds.has(id));
        const sources = new Set(restore ? origin.sources : []);
        const originals = outline.blocks.filter(block => sources.has(block.id));
        duplicateOrigin.current = null;
        flushSync(isRedo ? redo : undo);
        if (restore && originals.length && !listRef.current?.querySelector(`[data-block-id="${origin.copies[0]}"]`)) {
          if (origin.offset !== undefined) focusBlockNow(originals[0].id, origin.offset);
          else selectBlocks(originals, origin.anchor);
        } else if (!listRef.current?.querySelector('.quilt-block-selected')) {
          e.currentTarget.blur();
        }
      }
      return;
    }
    const first = outline.blocks.findIndex(block => selectedBlockIds.has(block.id));
    if (first < 0) return;
    if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      const fallback = createBlock('paragraph');
      const focus = outline.blocks[first - 1] ?? outline.blocks.find(block => !selectedBlockIds.has(block.id)) ?? fallback;
      flushSync(() => {
        dispatch({ type: 'DELETE_SELECTION', ids: [...selectedBlockIds], fallback });
        clearSelection();
      });
      focusBlockNow(focus.id, first > 0 ? 'end' : 'start');
      return;
    }
    if (e.key === 'Escape' || e.key === 'Enter' || e.key.startsWith('Arrow')) {
      e.preventDefault();
      const start = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
      let last = first;
      while (last + 1 < outline.blocks.length && selectedBlockIds.has(outline.blocks[last + 1].id)) last++;
      if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // Expand or shrink a contiguous range of siblings, keeping subtrees intact.
        const row = outline.rows[first];
        const siblings = row.parent?.children ?? state.blocks;
        const roots = selectedRoots();
        const anchor = siblings.findIndex(block => block.id === blockAnchor.current);
        if (anchor < 0 || !roots.length) return;
        const edge = roots[0].id === blockAnchor.current ? roots[roots.length - 1] : roots[0];
        const next = siblings.indexOf(edge) + (start ? -1 : 1);
        if (next >= 0 && next < siblings.length) {
          selectBlocks(siblings.slice(Math.min(anchor, next), Math.max(anchor, next) + 1), blockAnchor.current);
        }
        return;
      }
      if (e.key.startsWith('Arrow')) {
        const neighbor = outline.blocks[start ? first - 1 : last + 1];
        if (neighbor) {
          selectBlocks([neighbor]);
          return;
        }
      }
      e.currentTarget.blur();
      focusBlockNow(outline.blocks[start || e.key === 'Enter' ? first : last].id, start ? 'start' : 'end');
    }
  };

  return (
    <div ref={listRef} className="quilt-block-list" onMouseDown={handleMouseDown} onKeyDown={handleListKeyDown}>
      {selectedBlockIds.size > 0 && <textarea
        ref={selectionInput}
        className="quilt-selection-input"
        tabIndex={-1}
        spellCheck={false}
        onBlur={clearSelection}
        onInput={e => {
          if (!(e.nativeEvent as InputEvent).isComposing) replaceSelection(e.currentTarget.value);
        }}
        onCompositionEnd={e => replaceSelection(e.currentTarget.value)}
        onKeyDown={handleSelectedKeyDown}
      />}
      {outline.blocks.map((block, index) => (
        <BlockComponent
          key={block.id}
          block={block}
          index={index}
          numberedIndex={outline.rows[index].ordinal}
        />
      ))}
    </div>
  );
}
