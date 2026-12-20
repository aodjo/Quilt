/**
 * BlockWrapper - Container for each block with drag-and-drop support.
 *
 * Features:
 * - Drag handle for reordering blocks
 * - Visual drop indicators (before/after)
 * - Multi-block drag when multiple blocks are selected
 * - Right-click opens context menu
 */
import { useState, useCallback, useRef, memo, useEffect } from 'react';
import { DragHandle } from './DragHandle';
import { useEditorContext } from './EditorContext';
import { createGhost } from './dragGhost';
import { RowBlockComments } from '../../components/database/RowBlockComments';

/**
 * Shared drag state across all BlockWrapper instances.
 *
 * Module-level state is used because drag operations span multiple
 * components and need to be coordinated globally.
 */
let activeDrag: {
  blockId: string;
  sourceEl: HTMLElement;
  ghost: HTMLElement;
  offsetY: number;
} | null = null;

/**
 * Props for BlockWrapper component.
 *
 * @property blockId - Unique identifier for the block
 * @property blockType - Type of block (e.g., 'paragraph', 'heading')
 * @property level - Optional nesting level for indentation
 * @property children - Block content to render
 */
interface Props {
  blockId: string;
  blockType: string;
  depth?: number;
  level?: number;
  slashActive?: boolean;
  children: React.ReactNode;
}

export const BlockWrapper = memo(function BlockWrapper({
  blockId,
  blockType,
  depth = 0,
  level,
  children,
  slashActive,
}: Props) {
  const { dispatch, openContextMenu, selectedBlockIds } = useEditorContext();
  const isSelected = selectedBlockIds.has(blockId);
  const [hovered, setHovered] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const mouseDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const didDragRef = useRef(false);

  /** Shows drag handle on mouse enter */
  const handleMouseEnter = useCallback(() => setHovered(true), []);
  /** Hides drag handle on mouse leave */
  const handleMouseLeave = useCallback(() => setHovered(false), []);

  /**
   * Handles mousedown on the drag handle to initiate block dragging.
   *
   * Implements a complete drag-and-drop flow:
   * 1. Records initial mouse position
   * 2. On 3px movement threshold, enters drag mode
   * 3. Creates ghost element showing dragged blocks
   * 4. Tracks mouse position to show drop indicators
   * 5. On mouseup, performs block move or opens context menu (if no drag)
   *
   * Supports multi-block drag when multiple blocks are selected.
   *
   * @param e - React mouse event from drag handle
   */
  const handleDragHandleMouseDown = useCallback(
    (e: React.MouseEvent) => {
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

        // Start drag after 3px threshold to distinguish from click
        if (!didDragRef.current && (dx > 3 || dy > 3)) {
          didDragRef.current = true;
          wrapper.classList.add('dragging');

          const parent = wrapper.parentElement;
          let dragBlocks: HTMLElement[] = [wrapper];
          if (parent && selectedBlockIds.size > 1 && selectedBlockIds.has(blockId)) {
            dragBlocks = Array.from(parent.querySelectorAll('.quilt-block')).filter((el) =>
              selectedBlockIds.has(el.getAttribute('data-block-id') || ''),
            ) as HTMLElement[];
            dragBlocks.forEach((el) => el.classList.add('dragging'));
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

        if (activeDrag?.ghost) {
          activeDrag.ghost.style.top = me.clientY - activeDrag.offsetY + 'px';
        }

        // Find drop target by Y position
        const allBlocks = wrapper.parentElement?.querySelectorAll('.quilt-block') ?? [];
        const draggingIds =
          selectedBlockIds.size > 1 && selectedBlockIds.has(blockId)
            ? selectedBlockIds
            : new Set([blockId]);
        let targetBlock: HTMLElement | null = null;
        let bestDist = Infinity;

        allBlocks.forEach((el) => {
          const elId = el.getAttribute('data-block-id') || '';
          if (draggingIds.has(elId)) return;
          const rect = el.getBoundingClientRect();
          const mid = rect.top + rect.height / 2;
          const dist = Math.abs(me.clientY - mid);
          if (dist < bestDist && me.clientY >= rect.top - 4 && me.clientY <= rect.bottom + 4) {
            bestDist = dist;
            targetBlock = el as HTMLElement;
          }
        });

        document.querySelectorAll('.drop-before, .drop-after, .drop-inside').forEach((el) => {
          el.classList.remove('drop-before', 'drop-after', 'drop-inside');
        });

        if (targetBlock) {
          const rect = (targetBlock as HTMLElement).getBoundingClientRect();
          const mid = rect.top + rect.height / 2;
          const toggle = (targetBlock as HTMLElement).querySelector('.quilt-toggle-arrow[aria-expanded="true"]');
          if (toggle && me.clientY > rect.top + 9 && me.clientY < rect.bottom - 5) {
            (targetBlock as HTMLElement).classList.add('drop-inside');
          } else if (me.clientY < mid) {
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

        if (activeDrag?.ghost) {
          activeDrag.ghost.remove();
        }
        document.querySelectorAll('.quilt-block.dragging').forEach((el) => {
          el.classList.remove('dragging');
        });

        if (didDragRef.current && activeDrag) {
          const dropTarget = document.querySelector(
            '.drop-before, .drop-after, .drop-inside',
          ) as HTMLElement | null;
          if (dropTarget) {
            const targetId = dropTarget.getAttribute('data-block-id');
            const position = dropTarget.classList.contains('drop-inside') ? 'inside'
              : dropTarget.classList.contains('drop-before') ? 'before' : 'after';
            dropTarget.classList.remove('drop-before', 'drop-after', 'drop-inside');
            if (targetId) {
              if (selectedBlockIds.size > 1 && selectedBlockIds.has(blockId)) {
                if (!selectedBlockIds.has(targetId)) {
                  dispatch({
                    type: 'MOVE_BLOCKS',
                    ids: Array.from(selectedBlockIds),
                    toId: targetId,
                    position,
                  });
                }
              } else if (targetId !== blockId) {
                dispatch({ type: 'MOVE_BLOCK', fromId: blockId, toId: targetId, position });
              }
            }
          }
        }

        // Click without drag opens context menu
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
    },
    [blockId, dispatch, openContextMenu, selectedBlockIds],
  );

  /**
   * Effect: Cleans up drop indicator classes on unmount.
   *
   * Ensures no stale drop indicators remain if component unmounts
   * during a drag operation.
   */
  useEffect(() => {
    return () => {
      document.querySelectorAll('.drop-before, .drop-after, .drop-inside').forEach((el) => {
        el.classList.remove('drop-before', 'drop-after', 'drop-inside');
      });
    };
  }, []);

  return (
    <div
      ref={wrapperRef}
      className={`quilt-block${isSelected ? ' quilt-block-selected' : ''}`}
      data-slash-active={slashActive || undefined}
      data-block-id={blockId}
      data-type={blockType}
      data-level={level}
      data-depth={depth}
      style={depth ? { marginInlineStart: `min(${depth * 32}px, 75%)` } : undefined}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <DragHandle visible={hovered} onMouseDown={handleDragHandleMouseDown} />
      {children}
      <RowBlockComments blockId={blockId} />
    </div>
  );
});
