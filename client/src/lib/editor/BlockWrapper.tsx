import { useState, useCallback, useRef, memo, useEffect } from 'react';
import { DragHandle } from './DragHandle';
import { useEditorContext } from './EditorContext';

// Module-level drag state (shared across all BlockWrappers)
let activeDrag: {
  blockId: string;
  sourceEl: HTMLElement;
  ghost: HTMLElement;
  offsetY: number;
} | null = null;

function createGhost(blocks: HTMLElement[], mouseY: number): { ghost: HTMLElement; offsetY: number } {
  const ghost = document.createElement('div');
  ghost.className = 'quilt-drag-ghost';

  // Use the first block to determine width
  const firstRect = blocks[0].getBoundingClientRect();
  ghost.style.width = firstRect.width + 'px';

  for (const block of blocks) {
    const clone = block.cloneNode(true) as HTMLElement;
    // Remove drag handles from clone
    clone.querySelectorAll('.quilt-drag-handle').forEach(h => h.remove());
    // Reset positioning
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

interface Props {
  blockId: string;
  blockType: string;
  level?: number;
  children: React.ReactNode;
}

export const BlockWrapper = memo(function BlockWrapper({ blockId, blockType, level, children }: Props) {
  const { dispatch, openContextMenu, selectedBlockIds } = useEditorContext();
  const isSelected = selectedBlockIds.has(blockId);
  const [hovered, setHovered] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const mouseDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const didDragRef = useRef(false);

  const handleMouseEnter = useCallback(() => setHovered(true), []);
  const handleMouseLeave = useCallback(() => setHovered(false), []);

  const handleDragHandleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    mouseDownPosRef.current = { x: e.clientX, y: e.clientY };
    didDragRef.current = false;

    document.body.classList.add('quilt-grabbing');

    const handleMouseMove = (me: MouseEvent) => {
      if (!mouseDownPosRef.current) return;
      const dx = Math.abs(me.clientX - mouseDownPosRef.current.x);
      const dy = Math.abs(me.clientY - mouseDownPosRef.current.y);

      // Start drag after 3px threshold
      if (!didDragRef.current && (dx > 3 || dy > 3)) {
        didDragRef.current = true;
        wrapper.classList.add('dragging');

        // Collect blocks to include in ghost (selected or just this one)
        const parent = wrapper.parentElement;
        let dragBlocks: HTMLElement[] = [wrapper];
        if (parent && selectedBlockIds.size > 1 && selectedBlockIds.has(blockId)) {
          // Drag all selected blocks
          dragBlocks = Array.from(parent.querySelectorAll('.quilt-block'))
            .filter(el => selectedBlockIds.has(el.getAttribute('data-block-id') || '')) as HTMLElement[];
          dragBlocks.forEach(el => el.classList.add('dragging'));
        }

        const { ghost, offsetY } = createGhost(dragBlocks, me.clientY);

        activeDrag = {
          blockId,
          sourceEl: wrapper,
          ghost,
          offsetY,
        };
      }

      if (!didDragRef.current) return;

      // Move ghost
      if (activeDrag?.ghost) {
        activeDrag.ghost.style.top = (me.clientY - activeDrag.offsetY) + 'px';
      }

      // Find drop target by Y position (not elementsFromPoint, which misses gutter area)
      const allBlocks = wrapper.parentElement?.querySelectorAll('.quilt-block') ?? [];
      let targetBlock: HTMLElement | null = null;
      let bestDist = Infinity;

      allBlocks.forEach(el => {
        if (el === wrapper) return;
        const rect = el.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        const dist = Math.abs(me.clientY - mid);
        if (dist < bestDist && me.clientY >= rect.top - 4 && me.clientY <= rect.bottom + 4) {
          bestDist = dist;
          targetBlock = el as HTMLElement;
        }
      });

      // Clear all existing indicators
      document.querySelectorAll('.drop-before, .drop-after').forEach(el => {
        el.classList.remove('drop-before', 'drop-after');
      });

      if (targetBlock) {
        const rect = (targetBlock as HTMLElement).getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (me.clientY < mid) {
          (targetBlock as HTMLElement).classList.add('drop-before');
        } else {
          (targetBlock as HTMLElement).classList.add('drop-after');
        }
      }
    };

    const handleMouseUp = (me: MouseEvent) => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.classList.remove('quilt-grabbing');

      // Remove ghost and dragging state from all blocks
      if (activeDrag?.ghost) {
        activeDrag.ghost.remove();
      }
      document.querySelectorAll('.quilt-block.dragging').forEach(el => {
        el.classList.remove('dragging');
      });

      // Find drop target and perform move
      if (didDragRef.current && activeDrag) {
        const dropTarget = document.querySelector('.drop-before, .drop-after') as HTMLElement | null;
        if (dropTarget) {
          const targetId = dropTarget.getAttribute('data-block-id');
          const position = dropTarget.classList.contains('drop-before') ? 'before' : 'after';
          dropTarget.classList.remove('drop-before', 'drop-after');
          if (targetId && targetId !== blockId) {
            dispatch({ type: 'MOVE_BLOCK', fromId: blockId, toId: targetId, position });
          }
        }
      }

      // If didn't drag → open context menu
      if (!didDragRef.current && mouseDownPosRef.current) {
        const dx = Math.abs(me.clientX - mouseDownPosRef.current.x);
        const dy = Math.abs(me.clientY - mouseDownPosRef.current.y);
        if (dx < 5 && dy < 5) {
          const rect = wrapper.querySelector('.quilt-drag-handle')?.getBoundingClientRect();
          if (rect) {
            openContextMenu(blockId, rect.left, rect.bottom + 4);
          }
        }
      }

      activeDrag = null;
      mouseDownPosRef.current = null;
      didDragRef.current = false;
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  }, [blockId, dispatch, openContextMenu, selectedBlockIds]);

  // Clean up indicators on unmount
  useEffect(() => {
    return () => {
      document.querySelectorAll('.drop-before, .drop-after').forEach(el => {
        el.classList.remove('drop-before', 'drop-after');
      });
    };
  }, []);

  return (
    <div
      ref={wrapperRef}
      className={`quilt-block${isSelected ? ' quilt-block-selected' : ''}`}
      data-block-id={blockId}
      data-type={blockType}
      data-level={level}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <DragHandle visible={hovered} onMouseDown={handleDragHandleMouseDown} />
      {children}
    </div>
  );
});
