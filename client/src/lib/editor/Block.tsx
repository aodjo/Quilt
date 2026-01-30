import { useCallback, memo } from 'react';
import { useEditorContext } from './EditorContext';
import { ParagraphBlock } from './blocks/ParagraphBlock';
import type { Block as BlockType, InlineContent } from './types';
import { createBlock } from './utils';
import { focusBlock, isCursorAtStart, getCursorOffset } from './selection';
import { contentToText } from './InlineContent';

interface Props {
  block: BlockType;
  index: number;
}

export const BlockComponent = memo(function BlockComponent({ block, index }: Props) {
  const { state, dispatch, customBlockRenderers } = useEditorContext();

  const handleContentChange = useCallback((content: InlineContent[]) => {
    dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content });
  }, [dispatch, block.id]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    const el = e.currentTarget as HTMLElement;

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const offset = getCursorOffset(el);
      const fullText = contentToText(block.content);
      const beforeText = fullText.slice(0, offset);
      const afterText = fullText.slice(offset);

      // Update current block with text before cursor
      const beforeContent: InlineContent[] = beforeText
        ? [{ type: 'text', text: beforeText, styles: {} }]
        : [];
      dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content: beforeContent });

      // Create new block with text after cursor
      const afterContent: InlineContent[] = afterText
        ? [{ type: 'text', text: afterText, styles: {} }]
        : [];
      const newBlock = createBlock('paragraph', { content: afterContent });
      dispatch({ type: 'INSERT_BLOCK_AFTER', afterId: block.id, block: newBlock });
      focusBlock(newBlock.id, 'start');
    }

    if (e.key === 'Backspace' && isCursorAtStart(el)) {
      e.preventDefault();
      // If not paragraph, convert to paragraph first
      if (block.type !== 'paragraph') {
        dispatch({ type: 'TURN_INTO', id: block.id, blockType: 'paragraph' });
        return;
      }
      // Merge with previous block
      if (index === 0) return;
      const prevBlock = state.blocks[index - 1];
      if (prevBlock.type === 'childPage') return; // Can't merge into childPage

      const prevText = contentToText(prevBlock.content);
      const currentText = contentToText(block.content);
      const mergedContent: InlineContent[] = (prevText + currentText)
        ? [{ type: 'text', text: prevText + currentText, styles: {} }]
        : [];

      dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: prevBlock.id, content: mergedContent });
      dispatch({ type: 'DELETE_BLOCK', id: block.id });
      focusBlock(prevBlock.id, prevText.length);
    }

    if (e.key === 'ArrowUp' && isCursorAtStart(el)) {
      if (index > 0) {
        e.preventDefault();
        focusBlock(state.blocks[index - 1].id, 'end');
      }
    }

    if (e.key === 'ArrowDown') {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const offset = getCursorOffset(el);
        const total = el.textContent?.length || 0;
        if (offset >= total && index < state.blocks.length - 1) {
          e.preventDefault();
          focusBlock(state.blocks[index + 1].id, 'start');
        }
      }
    }
  }, [block, index, state.blocks, dispatch]);

  // Custom block renderer
  const customRenderer = customBlockRenderers[block.type];
  if (customRenderer) {
    return (
      <div className="quilt-block" data-block-id={block.id} data-type={block.type}>
        {customRenderer.render(block)}
      </div>
    );
  }

  // Default paragraph rendering
  const blockContent = (() => {
    switch (block.type) {
      case 'paragraph':
      default:
        return (
          <ParagraphBlock
            block={block}
            onContentChange={handleContentChange}
            onKeyDown={handleKeyDown}
          />
        );
    }
  })();

  return (
    <div
      className="quilt-block"
      data-block-id={block.id}
      data-type={block.type}
    >
      {blockContent}
    </div>
  );
});
