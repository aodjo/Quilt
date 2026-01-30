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
  const { dispatch } = useEditorContext();
  const [hovered, setHovered] = useState(false);
  const [dropPosition, setDropPosition] = useState<'before' | 'after' | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef(false);

  const handleMouseEnter = useCallback(() => setHovered(true), []);
  const handleMouseLeave = useCallback(() => setHovered(false), []);

  const handleDragHandleMouseDown = useCallback((_e: React.MouseEvent) => {
    // Start a custom drag from the handle
    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    isDraggingRef.current = true;
    wrapper.setAttribute('draggable', 'true');

    // Need to start drag on next tick since we just set draggable
    const handleDragStart = (de: DragEvent) => {
      if (!de.dataTransfer) return;
      de.dataTransfer.setData('text/plain', blockId);
      de.dataTransfer.effectAllowed = 'move';
      wrapper.classList.add('dragging');
    };

    const handleDragEnd = () => {
      wrapper.removeAttribute('draggable');
      wrapper.classList.remove('dragging');
      isDraggingRef.current = false;
      wrapper.removeEventListener('dragstart', handleDragStart);
      wrapper.removeEventListener('dragend', handleDragEnd);
    };

    wrapper.addEventListener('dragstart', handleDragStart);
    wrapper.addEventListener('dragend', handleDragEnd);
  }, [blockId]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    const y = e.clientY - rect.top;
    const mid = rect.height / 2;
    setDropPosition(y < mid ? 'before' : 'after');
  }, []);

  const handleDragLeave = useCallback(() => {
    setDropPosition(null);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const draggedId = e.dataTransfer.getData('text/plain');
    if (draggedId && draggedId !== blockId && dropPosition) {
      dispatch({ type: 'MOVE_BLOCK', fromId: draggedId, toId: blockId, position: dropPosition });
    }
    setDropPosition(null);
  }, [blockId, dropPosition, dispatch]);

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
      <DragHandle visible={hovered} onMouseDown={handleDragHandleMouseDown} />
      {children}
    </div>
  );
});
