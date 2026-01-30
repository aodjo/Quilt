import { useState, useCallback, useRef, memo } from 'react';
import { DragHandle } from './DragHandle';
import { useEditorContext } from './EditorContext';

interface Props {
  blockId: string;
  blockType: string;
  level?: number;
  children: React.ReactNode;
}

export const BlockWrapper = memo(function BlockWrapper({ blockId, blockType, level, children }: Props) {
  const { dispatch, openContextMenu } = useEditorContext();
  const [hovered, setHovered] = useState(false);
  const [dropPosition, setDropPosition] = useState<'before' | 'after' | null>(null);
  const dropPositionRef = useRef<'before' | 'after' | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef(false);
  const mouseDownPosRef = useRef<{ x: number; y: number } | null>(null);

  const handleMouseEnter = useCallback(() => setHovered(true), []);
  const handleMouseLeave = useCallback(() => setHovered(false), []);

  const handleDragHandleMouseDown = useCallback((e: React.MouseEvent) => {
    // Right-click or ctrl+click → open context menu
    // Left-click → start drag
    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    // Store mouse position for potential context menu
    mouseDownPosRef.current = { x: e.clientX, y: e.clientY };

    isDraggingRef.current = true;
    wrapper.setAttribute('draggable', 'true');
    document.body.classList.add('quilt-grabbing');

    const cleanup = () => {
      wrapper.removeAttribute('draggable');
      wrapper.classList.remove('dragging');
      document.body.classList.remove('quilt-grabbing');
      isDraggingRef.current = false;
      wrapper.removeEventListener('dragstart', handleDragStart);
      wrapper.removeEventListener('dragend', handleDragEnd2);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    const handleDragStart = (de: DragEvent) => {
      if (!de.dataTransfer) return;
      de.dataTransfer.setData('text/plain', blockId);
      de.dataTransfer.effectAllowed = 'move';
      wrapper.classList.add('dragging');
    };

    const handleDragEnd2 = () => cleanup();
    const handleMouseUp = () => cleanup();

    wrapper.addEventListener('dragstart', handleDragStart);
    wrapper.addEventListener('dragend', handleDragEnd2);
    document.addEventListener('mouseup', handleMouseUp);
  }, [blockId]);

  const handleDragHandleClick = useCallback((e: React.MouseEvent) => {
    // Open context menu on click (not after drag)
    if (!isDraggingRef.current || !mouseDownPosRef.current) return;
    const dx = Math.abs(e.clientX - mouseDownPosRef.current.x);
    const dy = Math.abs(e.clientY - mouseDownPosRef.current.y);
    // Only open if mouse didn't move much (wasn't a drag)
    if (dx < 5 && dy < 5) {
      const handle = e.currentTarget as HTMLElement;
      const rect = handle.getBoundingClientRect();
      openContextMenu(blockId, rect.left, rect.bottom + 4);
    }
    isDraggingRef.current = false;
    mouseDownPosRef.current = null;
  }, [blockId, openContextMenu]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    const y = e.clientY - rect.top;
    const mid = rect.height / 2;
    const pos = y < mid ? 'before' : 'after';
    dropPositionRef.current = pos;
    setDropPosition(pos);
  }, []);

  const handleDragLeave = useCallback(() => {
    dropPositionRef.current = null;
    setDropPosition(null);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const draggedId = e.dataTransfer.getData('text/plain');
    const pos = dropPositionRef.current;
    if (draggedId && draggedId !== blockId && pos) {
      dispatch({ type: 'MOVE_BLOCK', fromId: draggedId, toId: blockId, position: pos });
    }
    dropPositionRef.current = null;
    setDropPosition(null);
  }, [blockId, dispatch]);

  const dropClass = dropPosition ? `drop-${dropPosition}` : '';

  return (
    <div
      ref={wrapperRef}
      className={`quilt-block ${dropClass}`}
      data-block-id={blockId}
      data-type={blockType}
      data-level={level}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <DragHandle visible={hovered} onMouseDown={handleDragHandleMouseDown} onClick={handleDragHandleClick} />
      {children}
    </div>
  );
});
