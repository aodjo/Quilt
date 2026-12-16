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
import { createBlock } from './utils';
import { focusBlock } from './selection';
import { contentToText, splitContentAt, mergeContent } from './inline';
import type { InlineContent } from './types';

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

export function BlockList() {
  const { state, dispatch, selectedBlockIds, clearSelection, openFormatToolbar, formatToolbar } =
    useEditorContext();
  const listRef = useRef<HTMLDivElement>(null);

  const dragState = useRef<{
    startX: number;
    startY: number;
    startNode: Node;
    startOffset: number;
    startBlockId: string;
    crossBlock: boolean;
  } | null>(null);

  // Calculate numbered list indices
  let numberedCount = 0;
  const numberedIndices: (number | undefined)[] = state.blocks.map((block, i) => {
    if (block.type === 'numberedListItem') {
      if (i > 0 && state.blocks[i - 1].type === 'numberedListItem') {
        numberedCount++;
      } else {
        numberedCount = 1;
      }
      return numberedCount;
    }
    numberedCount = 0;
    return undefined;
  });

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
        if (target === listRef.current && state.blocks.length > 0) {
          e.preventDefault();
          focusBlock(state.blocks[state.blocks.length - 1].id, 'end');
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
    [selectedBlockIds.size, clearSelection, state.blocks],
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
    return () => restoreEditables(list);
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
    const NON_INPUT_KEYS = new Set([
      'Shift',
      'Control',
      'Alt',
      'Meta',
      'CapsLock',
      'Escape',
      'Tab',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'F1',
      'F2',
      'F3',
      'F4',
      'F5',
      'F6',
      'F7',
      'F8',
      'F9',
      'F10',
      'F11',
      'F12',
    ]);

    const handleKeyDown = (e: KeyboardEvent) => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

      const range = sel.getRangeAt(0);
      const startBlockId = findBlockId(range.startContainer);
      const endBlockId = findBlockId(range.endContainer);

      if (!startBlockId || !endBlockId || startBlockId === endBlockId) return;

      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return;
      if (NON_INPUT_KEYS.has(e.key)) return;

      e.preventDefault();

      const startEl = document.querySelector(
        `[data-block-id="${startBlockId}"] [contenteditable]`,
      ) as HTMLElement;
      const endEl = document.querySelector(
        `[data-block-id="${endBlockId}"] [contenteditable]`,
      ) as HTMLElement;
      if (!startEl || !endEl) return;

      const startOffset = getCharOffset(startEl, range.startContainer, range.startOffset);
      const endOffset = getCharOffset(endEl, range.endContainer, range.endOffset);

      const startIdx = state.blocks.findIndex((b) => b.id === startBlockId);
      const endIdx = state.blocks.findIndex((b) => b.id === endBlockId);
      if (startIdx === -1 || endIdx === -1) return;

      // Split content at selection points, preserving styles
      const [beforeContent] = splitContentAt(state.blocks[startIdx].content, startOffset);
      const [, afterContent] = splitContentAt(state.blocks[endIdx].content, endOffset);

      const ids = state.blocks.slice(startIdx, endIdx + 1).map(({ id }) => id);
      const first = state.blocks[startIdx];
      if (e.key === 'Enter') {
        const newBlock = createBlock('paragraph', { content: afterContent });
        dispatch({ type: 'REPLACE_BLOCK_RANGE', ids, blocks: [{ ...first, content: beforeContent }, newBlock] });
        focusBlock(newBlock.id, 'start');
      } else {
        const insertChar =
          e.key === 'Backspace' || e.key === 'Delete' ? '' : e.key.length === 1 ? e.key : '';

        // Insert typed character with no style, then merge with after content
        const insertContent: InlineContent[] = insertChar
          ? [{ type: 'text', text: insertChar, styles: {} }]
          : [];
        const merged = mergeContent(mergeContent(beforeContent, insertContent), afterContent);
        const beforeText = contentToText(beforeContent);

        dispatch({ type: 'REPLACE_BLOCK_RANGE', ids, blocks: [{ ...first, content: merged }] });
        focusBlock(startBlockId, beforeText.length + insertChar.length);
      }

      sel.removeAllRanges();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [state.blocks, dispatch]);

  /**
   * Effect: Handles keyboard events for block-level selection.
   *
   * When blocks are selected (via drag handle):
   * - Backspace/Delete: Removes selected blocks, creates empty block if all deleted
   * - Escape: Clears block selection
   */
  useEffect(() => {
    if (selectedBlockIds.size === 0) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || selectedBlockIds.size === 0) return;

      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        const firstSelectedIdx = state.blocks.findIndex((b) => selectedBlockIds.has(b.id));
        const focusIdx = firstSelectedIdx > 0 ? firstSelectedIdx - 1 : -1;

        const remaining = state.blocks.filter((b) => !selectedBlockIds.has(b.id));
        if (remaining.length === 0) {
          const newBlock = createBlock('paragraph');
          dispatch({ type: 'SET_BLOCKS', blocks: [newBlock] });
          clearSelection();
          focusBlock(newBlock.id, 'start');
        } else {
          for (const id of selectedBlockIds) {
            dispatch({ type: 'DELETE_BLOCK', id });
          }
          clearSelection();
          if (focusIdx >= 0 && focusIdx < remaining.length) {
            focusBlock(remaining[focusIdx].id, 'end');
          } else if (remaining.length > 0) {
            focusBlock(remaining[0].id, 'start');
          }
        }
        return;
      }

      if (e.key === 'Escape') {
        clearSelection();
        return;
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [selectedBlockIds, state.blocks, dispatch, clearSelection]);

  return (
    <div ref={listRef} className="quilt-block-list" onMouseDown={handleMouseDown}>
      {state.blocks.map((block, index) => (
        <BlockComponent
          key={block.id}
          block={block}
          index={index}
          numberedIndex={numberedIndices[index]}
        />
      ))}
    </div>
  );
}
