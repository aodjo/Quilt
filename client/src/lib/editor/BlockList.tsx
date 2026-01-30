import { useRef, useCallback, useEffect } from 'react';
import { useEditorContext } from './EditorContext';
import { BlockComponent } from './Block';
import { createBlock } from './utils';
import { focusBlock } from './selection';
import { createGhost } from './dragGhost';

function getBlockIdFromPoint(y: number, container: HTMLElement): string | null {
  const blocks = container.querySelectorAll('.quilt-block');
  for (const el of blocks) {
    const rect = el.getBoundingClientRect();
    if (y >= rect.top && y <= rect.bottom) {
      return el.getAttribute('data-block-id');
    }
  }
  return null;
}

export function BlockList() {
  const { state, dispatch, selectedBlockIds, setSelectedBlockIds, clearSelection } = useEditorContext();
  const listRef = useRef<HTMLDivElement>(null);
  const dragStartBlockId = useRef<string | null>(null);
  const isDraggingSelection = useRef(false);
  const ghostRef = useRef<{ ghost: HTMLElement; offsetY: number } | null>(null);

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
    // Ignore if clicking on drag handle or non-content area
    if ((e.target as HTMLElement).closest('.quilt-drag-handle')) return;

    const container = listRef.current;
    if (!container) return;

    const blockId = getBlockIdFromPoint(e.clientY, container);
    if (!blockId) return;

    dragStartBlockId.current = blockId;
    isDraggingSelection.current = false;

    // Clear previous block selection on new mousedown
    if (selectedBlockIds.size > 0) {
      clearSelection();
    }
  }, [selectedBlockIds.size, clearSelection]);

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    if (!dragStartBlockId.current || e.buttons !== 1) return;
    const container = listRef.current;
    if (!container) return;

    const currentBlockId = getBlockIdFromPoint(e.clientY, container);
    if (!currentBlockId || currentBlockId === dragStartBlockId.current) {
      // Still in same block — if we were in block selection, cancel
      if (isDraggingSelection.current && currentBlockId) {
        isDraggingSelection.current = false;
        clearSelection();
        // Remove ghost
        if (ghostRef.current) {
          ghostRef.current.ghost.remove();
          ghostRef.current = null;
        }
        document.querySelectorAll('.quilt-block.dragging').forEach(el => el.classList.remove('dragging'));
      }
      return;
    }

    // Crossed block boundary → enter block selection mode
    if (!isDraggingSelection.current) {
      isDraggingSelection.current = true;
      window.getSelection()?.removeAllRanges();
    }

    // Calculate range of selected blocks
    const startIdx = state.blocks.findIndex(b => b.id === dragStartBlockId.current);
    const endIdx = state.blocks.findIndex(b => b.id === currentBlockId);
    if (startIdx === -1 || endIdx === -1) return;

    const from = Math.min(startIdx, endIdx);
    const to = Math.max(startIdx, endIdx);
    const ids = new Set<string>();
    for (let i = from; i <= to; i++) {
      ids.add(state.blocks[i].id);
    }
    setSelectedBlockIds(ids);

    // Create/update ghost for selected blocks
    if (ghostRef.current) {
      ghostRef.current.ghost.remove();
    }
    const selectedEls = Array.from(container.querySelectorAll('.quilt-block'))
      .filter(el => ids.has(el.getAttribute('data-block-id') || '')) as HTMLElement[];
    if (selectedEls.length > 0) {
      selectedEls.forEach(el => el.classList.add('dragging'));
      ghostRef.current = createGhost(selectedEls, e.clientY);
    }
  }, [state.blocks, clearSelection, setSelectedBlockIds]);

  const handleMouseUp = useCallback(() => {
    dragStartBlockId.current = null;
    isDraggingSelection.current = false;
    // Remove ghost
    if (ghostRef.current) {
      ghostRef.current.ghost.remove();
      ghostRef.current = null;
    }
    document.querySelectorAll('.quilt-block.dragging').forEach(el => el.classList.remove('dragging'));
  }, []);

  // Handle keyboard for block selection
  useEffect(() => {
    if (selectedBlockIds.size === 0) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (selectedBlockIds.size === 0) return;

      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        // Find the block before the first selected block to focus after deletion
        const firstSelectedIdx = state.blocks.findIndex(b => selectedBlockIds.has(b.id));
        const focusIdx = firstSelectedIdx > 0 ? firstSelectedIdx - 1 : -1;

        // Delete selected blocks (keep at least one)
        const remaining = state.blocks.filter(b => !selectedBlockIds.has(b.id));
        if (remaining.length === 0) {
          // All blocks selected → replace with empty paragraph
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
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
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
