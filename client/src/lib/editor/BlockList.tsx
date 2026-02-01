import { useRef, useCallback, useEffect } from 'react';
import { useEditorContext } from './EditorContext';
import { BlockComponent } from './Block';
import { createBlock } from './utils';
import { focusBlock } from './selection';

function getCaretFromPoint(x: number, y: number): { node: Node; offset: number } | null {
  // Standard (Chrome, Safari, Edge)
  if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
  }
  // Firefox
  if ((document as any).caretPositionFromPoint) {
    const pos = (document as any).caretPositionFromPoint(x, y);
    if (pos) return { node: pos.offsetNode, offset: pos.offset };
  }
  return null;
}

function findBlockId(node: Node): string {
  const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  return el?.closest('[data-block-id]')?.getAttribute('data-block-id') || '';
}

export function BlockList() {
  const { state, dispatch, selectedBlockIds, clearSelection } = useEditorContext();
  const listRef = useRef<HTMLDivElement>(null);

  const dragState = useRef<{
    startNode: Node;
    startOffset: number;
    startBlockId: string;
    crossBlock: boolean;
    startEditable: HTMLElement | null;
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

    // Record start caret for cross-block text selection
    const caret = getCaretFromPoint(e.clientX, e.clientY);
    if (caret) {
      const el = caret.node.nodeType === Node.ELEMENT_NODE
        ? caret.node as HTMLElement
        : caret.node.parentElement;
      const editable = el?.closest('[contenteditable]') as HTMLElement | null;
      dragState.current = {
        startNode: caret.node,
        startOffset: caret.offset,
        startBlockId: findBlockId(caret.node),
        crossBlock: false,
        startEditable: editable,
      };
    }
  }, [selectedBlockIds.size, clearSelection]);

  // Cross-block text selection via mousemove
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (e.buttons !== 1) return;
      const drag = dragState.current;
      if (!drag) return;

      const caret = getCaretFromPoint(e.clientX, e.clientY);
      if (!caret) return;

      const currentBlockId = findBlockId(caret.node);

      // Mark as cross-block once we leave the starting block
      if (currentBlockId && currentBlockId !== drag.startBlockId) {
        if (!drag.crossBlock) {
          drag.crossBlock = true;
          // Temporarily disable contentEditable on starting element to kill
          // the browser's native selection drag that overrides setBaseAndExtent
          if (drag.startEditable) {
            drag.startEditable.contentEditable = 'false';
          }
          window.getSelection()?.removeAllRanges();
        }
      }

      // Within same block and never crossed — let native contentEditable handle it
      if (!drag.crossBlock) return;

      // Cross-block: programmatically set selection
      const sel = window.getSelection();
      if (!sel) return;
      try {
        sel.setBaseAndExtent(drag.startNode, drag.startOffset, caret.node, caret.offset);
      } catch {
        // Invalid node/offset — ignore
      }
    };

    const handleMouseUp = () => {
      const drag = dragState.current;
      // Restore contentEditable on the starting element
      if (drag?.crossBlock && drag.startEditable) {
        drag.startEditable.contentEditable = 'true';
      }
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
