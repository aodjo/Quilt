// Shared ghost creation for drag operations

export function createGhost(blocks: HTMLElement[], mouseY: number): { ghost: HTMLElement; offsetY: number } {
  const ghost = document.createElement('div');
  ghost.className = 'quilt-drag-ghost';

  const firstRect = blocks[0].getBoundingClientRect();
  ghost.style.width = firstRect.width + 'px';

  for (const block of blocks) {
    const clone = block.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.quilt-drag-handle').forEach(h => h.remove());
    clone.style.position = 'static';
    clone.style.opacity = '1';
    clone.classList.remove('dragging', 'quilt-block-selected');
    ghost.appendChild(clone);
  }

  const offsetY = mouseY - firstRect.top;
  ghost.style.position = 'fixed';
  ghost.style.top = (mouseY - offsetY) + 'px';
  ghost.style.left = firstRect.left + 'px';
  ghost.style.pointerEvents = 'none';
  ghost.style.zIndex = '9999';
  document.body.appendChild(ghost);

  return { ghost, offsetY };
}

export function removeGhost(ghost: HTMLElement | null) {
  ghost?.remove();
}
