import { useRef, useCallback, useEffect } from 'react';
import { useEditorContext } from './EditorContext';
import { BlockComponent } from './Block';
import { createBlock } from './utils';
import { focusBlock } from './selection';

function findBlockId(node: Node): string {
  const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  return el?.closest('[data-block-id]')?.getAttribute('data-block-id') || '';
}

function getBlockIdFromPoint(x: number, y: number): string {
  const el = document.elementFromPoint(x, y);
  if (!el) return '';
  const block = el.closest('[data-block-id]');
  return block?.getAttribute('data-block-id') || '';
}

export function BlockList() {
  const { state, dispatch, selectedBlockIds, setSelectedBlockIds, clearSelection } = useEditorContext();
  const listRef = useRef<HTMLDivElement>(null);

  // Refs for accessing latest state in document-level listeners
  const blocksRef = useRef(state.blocks);
  blocksRef.current = state.blocks;
  const setSelectedRef = useRef(setSelectedBlockIds);
  setSelectedRef.current = setSelectedBlockIds;

  const dragState = useRef<{
    startBlockId: string;
    crossBlock: boolean;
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
    if ((e.target as HTMLElement).closest('.quilt-context-menu')) return;
    if ((e.target as HTMLElement).closest('.quilt-slash-menu')) return;
    if ((e.target as HTMLElement).closest('.quilt-mention-menu')) return;

    // Clear block selection on click
    if (selectedBlockIds.size > 0) {
      clearSelection();
    }

    // Record start block for cross-block selection
    const blockId = findBlockId(e.target as Node) || getBlockIdFromPoint(e.clientX, e.clientY);
    if (blockId) {
      dragState.current = {
        startBlockId: blockId,
        crossBlock: false,
      };
    }
  }, [selectedBlockIds.size, clearSelection]);

  // Cross-block selection via mousemove → block-level selection
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (e.buttons !== 1) return;
      const drag = dragState.current;
      if (!drag) return;

      const currentBlockId = getBlockIdFromPoint(e.clientX, e.clientY)
        || findBlockId(e.target as Node);
      if (!currentBlockId) return;

      if (currentBlockId !== drag.startBlockId) {
        if (!drag.crossBlock) {
          drag.crossBlock = true;
          // Clear native text selection when entering block-level selection
          window.getSelection()?.removeAllRanges();
        }

        // Select all blocks between start and current (inclusive)
        const blocks = blocksRef.current;
        const startIdx = blocks.findIndex(b => b.id === drag.startBlockId);
        const endIdx = blocks.findIndex(b => b.id === currentBlockId);
        if (startIdx === -1 || endIdx === -1) return;

        const from = Math.min(startIdx, endIdx);
        const to = Math.max(startIdx, endIdx);
        const ids = new Set(blocks.slice(from, to + 1).map(b => b.id));
        setSelectedRef.current(ids);

        // Keep clearing native selection during drag
        window.getSelection()?.removeAllRanges();
      } else if (drag.crossBlock) {
        // Moved back to start block only — clear block selection
        drag.crossBlock = false;
        setSelectedRef.current(new Set());
      }
    };

    const handleMouseUp = () => {
      dragState.current = null;
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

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
