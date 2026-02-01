import { useRef, useCallback, useEffect } from 'react';
import { useEditorContext } from './EditorContext';
import { BlockComponent } from './Block';
import { createBlock } from './utils';
import { focusBlock } from './selection';

function getBlockIdFromPoint(y: number, container: HTMLElement): string | null {
  const blocks = container.querySelectorAll('.quilt-block');
  for (const block of blocks) {
    const rect = block.getBoundingClientRect();
    if (y >= rect.top && y <= rect.bottom) {
      return block.getAttribute('data-block-id');
    }
  }
  // If above/below all blocks, snap to first/last
  if (blocks.length > 0) {
    const firstRect = blocks[0].getBoundingClientRect();
    if (y < firstRect.top) return blocks[0].getAttribute('data-block-id');
    const lastRect = blocks[blocks.length - 1].getBoundingClientRect();
    if (y > lastRect.bottom) return blocks[blocks.length - 1].getAttribute('data-block-id');
  }
  return null;
}

function getBlockRange(blocks: { id: string }[], startId: string, endId: string): Set<string> {
  const ids = blocks.map(b => b.id);
  const startIdx = ids.indexOf(startId);
  const endIdx = ids.indexOf(endId);
  if (startIdx === -1 || endIdx === -1) return new Set();
  const lo = Math.min(startIdx, endIdx);
  const hi = Math.max(startIdx, endIdx);
  return new Set(ids.slice(lo, hi + 1));
}

export function BlockList() {
  const { state, dispatch, selectedBlockIds, setSelectedBlockIds, clearSelection } = useEditorContext();
  const listRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    startBlockId: string;
    startY: number;
    isDragging: boolean;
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

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('.quilt-drag-handle')) return;
    if ((e.target as HTMLElement).closest('.quilt-format-toolbar')) return;

    // Clear block selection on click
    if (selectedBlockIds.size > 0) {
      clearSelection();
    }

    // Start tracking for cross-block drag
    if (!listRef.current) return;
    const blockId = getBlockIdFromPoint(e.clientY, listRef.current);
    if (blockId) {
      dragRef.current = { startBlockId: blockId, startY: e.clientY, isDragging: false };
    }
  }, [selectedBlockIds.size, clearSelection]);

  // Global mousemove/mouseup for cross-block drag selection
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag || !listRef.current) return;

      const currentBlockId = getBlockIdFromPoint(e.clientY, listRef.current);
      if (!currentBlockId) return;

      // If still in the same block, don't switch to block selection
      if (currentBlockId === drag.startBlockId && !drag.isDragging) return;

      // Crossed block boundary → switch to block selection mode
      if (!drag.isDragging) {
        drag.isDragging = true;
        // Clear native text selection
        window.getSelection()?.removeAllRanges();
      }

      const selected = getBlockRange(state.blocks, drag.startBlockId, currentBlockId);
      setSelectedBlockIds(selected);
    };

    const handleMouseUp = () => {
      dragRef.current = null;
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [state.blocks, setSelectedBlockIds]);

  // Handle keyboard for block selection
  useEffect(() => {
    if (selectedBlockIds.size === 0) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (selectedBlockIds.size === 0) return;

      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        const firstSelectedIdx = state.blocks.findIndex(b => selectedBlockIds.has(b.id));
        const focusIdx = firstSelectedIdx > 0 ? firstSelectedIdx - 1 : -1;

        const remaining = state.blocks.filter(b => !selectedBlockIds.has(b.id));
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
    <div
      ref={listRef}
      className="quilt-block-list"
      onMouseDown={handleMouseDown}
    >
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
