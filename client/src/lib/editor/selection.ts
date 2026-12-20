/**
 * Selection utilities for managing cursor position and focus in contentEditable blocks.
 *
 * These functions handle the complexity of working with the Selection API
 * in contentEditable elements, including character offset calculations
 * and cross-text-node cursor positioning.
 */

/**
 * Focuses a block and sets cursor position.
 *
 * Uses requestAnimationFrame to ensure DOM is ready before focusing.
 * Supports three position modes:
 * - 'start': Places cursor at the beginning
 * - 'end': Places cursor at the end
 * - number: Places cursor at specific character offset
 *
 * @param blockId - The ID of the block to focus
 * @param position - Where to place the cursor (default: 'end')
 */
export function focusBlock(blockId: string, position: 'start' | 'end' | number = 'end') {
  requestAnimationFrame(() => focusBlockNow(blockId, position));
}

export function focusBlockNow(blockId: string, position: 'start' | 'end' | number) {
  const el = document.querySelector(
    `[data-block-id="${blockId}"] [contenteditable="true"]`,
  ) as HTMLElement | null;
  if (!el) {
    document.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"] > .quilt-child-link`)?.focus();
    return;
  }
  el.focus();

  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();

  if (typeof position === 'number') {
    // Set cursor at specific text offset
    const point = textPoint(el, position);
    sel.collapse(point.node, point.offset);
  } else if (position === 'start') {
    range.setStart(el, 0);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  } else {
    // end
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
}

/** Resolve a rendered character offset after styled text nodes are replaced. */
export function textPoint(el: HTMLElement, offset: number) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const len = node.textContent?.length || 0;
    if (offset <= len) return { node, offset };
    offset -= len;
  }
  return { node: el, offset: el.childNodes.length };
}

/**
 * Calculates the character offset of the current cursor position.
 *
 * Creates a range from the container start to the current cursor position,
 * then measures the text length within that range. This provides a consistent
 * way to track cursor position across different text nodes.
 *
 * @param container - The contentEditable container element
 * @returns The number of characters from the start to the cursor position
 */
export function getCursorOffset(container: HTMLElement): number {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return 0;
  const range = sel.getRangeAt(0);
  const preRange = document.createRange();
  preRange.setStart(container, 0);
  preRange.setEnd(range.startContainer, range.startOffset);
  return preRange.toString().length;
}

/**
 * Checks if the cursor is at the beginning of the container.
 *
 * Returns true only when the selection is collapsed (no text selected)
 * and the cursor offset is exactly zero.
 *
 * @param container - The contentEditable container element
 * @returns True if cursor is at the start, false otherwise
 */
export function isCursorAtStart(container: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed) return false;
  return getCursorOffset(container) === 0;
}

/**
 * Checks if the cursor is at the end of the container.
 *
 * Compares the current cursor offset with the total text content length.
 * Uses >= comparison to handle edge cases where offset might slightly
 * exceed length due to browser quirks.
 *
 * @param container - The contentEditable container element
 * @returns True if cursor is at the end, false otherwise
 */
export function isCursorAtEnd(container: HTMLElement): boolean {
  const offset = getCursorOffset(container);
  const total = container.textContent?.length || 0;
  return offset >= total;
}

/**
 * Extracts the plain text content from an HTML element.
 *
 * Provides a null-safe wrapper around textContent that returns
 * an empty string instead of null when the element has no text.
 *
 * @param el - The HTML element to extract text from
 * @returns The text content of the element, or empty string if none
 */
export function getTextContent(el: HTMLElement): string {
  return el.textContent || '';
}
