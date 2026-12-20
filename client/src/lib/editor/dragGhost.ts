/**
 * Drag ghost creation for block drag-and-drop operations.
 *
 * Creates a visual clone of dragged blocks that follows the cursor
 * during drag operations.
 */

/**
 * Creates a ghost element showing dragged blocks.
 *
 * Clones the provided block elements, removes drag handles,
 * positions the ghost at the mouse location, and appends to body.
 * The ghost follows the cursor during the drag operation.
 *
 * @param blocks - Array of block elements being dragged
 * @param mouseY - Current mouse Y position
 * @returns Object containing the ghost element and Y offset for positioning
 */
export function createGhost(
  blocks: HTMLElement[],
  mouseY: number,
): { ghost: HTMLElement; offsetY: number } {
  const ghost = document.createElement('div');
  ghost.className = 'quilt-drag-ghost';

  const firstRect = blocks[0].getBoundingClientRect();
  ghost.style.width = firstRect.width + 'px';

  for (const block of blocks) {
    const clone = block.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.quilt-drag-handle').forEach((h) => h.remove());
    clone.style.position = 'static';
    clone.style.opacity = '1';
    clone.classList.remove('dragging', 'quilt-block-selected');
    ghost.appendChild(clone);
  }

  const offsetY = mouseY - firstRect.top;
  ghost.style.position = 'fixed';
  ghost.style.top = mouseY - offsetY + 'px';
  ghost.style.left = firstRect.left + 'px';
  ghost.style.pointerEvents = 'none';
  ghost.style.zIndex = '9999';
  document.body.appendChild(ghost);

  return { ghost, offsetY };
}

/**
 * Removes a ghost element from the DOM.
 *
 * Safely handles null input for cases where ghost may not exist.
 *
 * @param ghost - Ghost element to remove, or null
 */
export function removeGhost(ghost: HTMLElement | null) {
  ghost?.remove();
}
