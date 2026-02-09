/**
 * Selection utilities for managing cursor position and focus in contentEditable blocks.
 */

/** Focuses a block and sets cursor position (start, end, or specific character offset). */
export function focusBlock(blockId: string, position: 'start' | 'end' | number = 'end') {
  requestAnimationFrame(() => {
    const el = document.querySelector(
      `[data-block-id="${blockId}"] [contenteditable="true"]`
    ) as HTMLElement | null;
    if (!el) return;
    el.focus();

    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();

    if (typeof position === 'number') {
      // Set cursor at specific text offset
      setCursorAtOffset(el, position, range, sel);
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
  });
}

function setCursorAtOffset(el: HTMLElement, offset: number, range: Range, sel: Selection) {
  let remaining = offset;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const len = node.textContent?.length || 0;
    if (remaining <= len) {
      range.setStart(node, remaining);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    remaining -= len;
  }
  // Fallback: set to end
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Returns the character offset of the cursor from the container start. */
export function getCursorOffset(container: HTMLElement): number {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return 0;
  const range = sel.getRangeAt(0);
  const preRange = document.createRange();
  preRange.setStart(container, 0);
  preRange.setEnd(range.startContainer, range.startOffset);
  return preRange.toString().length;
}

export function isCursorAtStart(container: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed) return false;
  return getCursorOffset(container) === 0;
}

export function isCursorAtEnd(container: HTMLElement): boolean {
  const offset = getCursorOffset(container);
  const total = container.textContent?.length || 0;
  return offset >= total;
}

export function getTextContent(el: HTMLElement): string {
  return el.textContent || '';
}
