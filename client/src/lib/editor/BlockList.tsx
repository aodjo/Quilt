import { useRef, useCallback, useEffect } from 'react';
import { useEditorContext } from './EditorContext';
import { BlockComponent } from './Block';
import { createBlock } from './utils';
import { focusBlock } from './selection';
import { contentToText } from './InlineContent';
import type { InlineContent } from './types';

function findBlockId(node: Node): string {
  const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  return el?.closest('[data-block-id]')?.getAttribute('data-block-id') || '';
}

export function BlockList() {
  const { state, dispatch, selectedBlockIds, clearSelection, openFormatToolbar } = useEditorContext();
  const listRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef(false);
  const disabledEditablesRef = useRef<HTMLElement[]>([]);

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

    // Start tracking for potential cross-block drag
    isDraggingRef.current = true;
  }, [selectedBlockIds.size, clearSelection]);

  // Cross-block text selection handling
  useEffect(() => {
    let startBlockId: string | null = null;

    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current || e.buttons !== 1) return;

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;

      const range = sel.getRangeAt(0);
      const currentStartBlockId = findBlockId(range.startContainer);
      const currentEndBlockId = findBlockId(range.endContainer);

      // Record start block on first move
      if (!startBlockId && currentStartBlockId) {
        startBlockId = currentStartBlockId;
      }

      // Check if we've crossed into a different block
      const isCrossBlock = currentStartBlockId && currentEndBlockId &&
                          currentStartBlockId !== currentEndBlockId;

      // Disable all contentEditables when crossing blocks (only once)
      if (isCrossBlock && disabledEditablesRef.current.length === 0) {
        const editables = listRef.current?.querySelectorAll('[contenteditable="true"]');
        if (editables) {
          editables.forEach(el => {
            const htmlEl = el as HTMLElement;
            htmlEl.setAttribute('contenteditable', 'false');
            disabledEditablesRef.current.push(htmlEl);
          });
        }
        // Add class for CSS user-select
        listRef.current?.classList.add('cross-block-selecting');
      }
    };

    const handleMouseUp = () => {
      // Restore contentEditables
      disabledEditablesRef.current.forEach(el => {
        el.setAttribute('contenteditable', 'true');
      });
      disabledEditablesRef.current = [];
      listRef.current?.classList.remove('cross-block-selecting');

      // Check for cross-block selection and show toolbar
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const startBlockId = findBlockId(range.startContainer);
        const endBlockId = findBlockId(range.endContainer);

        if (startBlockId && endBlockId && startBlockId !== endBlockId) {
          const rect = range.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) {
            openFormatToolbar(rect.left + rect.width / 2, rect.top - 8);
          }
        }
      }

      isDraggingRef.current = false;
      startBlockId = null;
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [openFormatToolbar]);

  // Handle typing/delete over cross-block text selection
  useEffect(() => {
    const getCharOffset = (container: HTMLElement, node: Node, offset: number): number => {
      try {
        const range = document.createRange();
        range.setStart(container, 0);
        range.setEnd(node, offset);
        return range.toString().length;
      } catch { return 0; }
    };

    const NON_INPUT_KEYS = new Set([
      'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Escape', 'Tab',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
      'Home', 'End', 'PageUp', 'PageDown',
      'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
    ]);

    const handleKeyDown = (e: KeyboardEvent) => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

      const range = sel.getRangeAt(0);
      const startBlockId = findBlockId(range.startContainer);
      const endBlockId = findBlockId(range.endContainer);

      // Only handle cross-block selections
      if (!startBlockId || !endBlockId || startBlockId === endBlockId) return;

      // Skip modifier combos (Ctrl+Z etc. handled elsewhere)
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Skip non-input keys
      if (NON_INPUT_KEYS.has(e.key)) return;

      e.preventDefault();

      // Calculate character offsets in start/end blocks
      const startEl = document.querySelector(`[data-block-id="${startBlockId}"] [contenteditable]`) as HTMLElement;
      const endEl = document.querySelector(`[data-block-id="${endBlockId}"] [contenteditable]`) as HTMLElement;
      if (!startEl || !endEl) return;

      const startOffset = getCharOffset(startEl, range.startContainer, range.startOffset);
      const endOffset = getCharOffset(endEl, range.endContainer, range.endOffset);

      const startIdx = state.blocks.findIndex(b => b.id === startBlockId);
      const endIdx = state.blocks.findIndex(b => b.id === endBlockId);
      if (startIdx === -1 || endIdx === -1) return;

      const startText = contentToText(state.blocks[startIdx].content);
      const endText = contentToText(state.blocks[endIdx].content);

      const beforeText = startText.slice(0, startOffset);
      const afterText = endText.slice(endOffset);

      // Delete intermediate + end blocks (reverse order to preserve indices)
      for (let i = endIdx; i > startIdx; i--) {
        dispatch({ type: 'DELETE_BLOCK', id: state.blocks[i].id });
      }

      if (e.key === 'Enter') {
        // Keep beforeText in first block, afterText in a new block
        const beforeContent: InlineContent[] = beforeText
          ? [{ type: 'text', text: beforeText, styles: {} }]
          : [];
        dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: startBlockId, content: beforeContent });

        const afterContent: InlineContent[] = afterText
          ? [{ type: 'text', text: afterText, styles: {} }]
          : [];
        const newBlock = createBlock('paragraph', { content: afterContent });
        dispatch({ type: 'INSERT_BLOCK_AFTER', afterId: startBlockId, block: newBlock });
        focusBlock(newBlock.id, 'start');
      } else {
        // Character input or Backspace/Delete
        const insertChar = (e.key === 'Backspace' || e.key === 'Delete') ? '' :
                           (e.key.length === 1 ? e.key : '');
        const mergedText = beforeText + insertChar + afterText;
        const mergedContent: InlineContent[] = mergedText
          ? [{ type: 'text', text: mergedText, styles: {} }]
          : [];

        dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: startBlockId, content: mergedContent });
        focusBlock(startBlockId, beforeText.length + insertChar.length);
      }

      sel.removeAllRanges();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [state.blocks, dispatch]);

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
