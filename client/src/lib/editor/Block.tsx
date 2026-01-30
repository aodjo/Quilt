import { useCallback, memo } from 'react';
import { useEditorContext } from './EditorContext';
import { ParagraphBlock } from './blocks/ParagraphBlock';
import { HeadingBlock } from './blocks/HeadingBlock';
import { ListItemBlock } from './blocks/ListItemBlock';
import { CodeBlock } from './blocks/CodeBlock';
import { QuoteBlock } from './blocks/QuoteBlock';
import type { Block as BlockType, InlineContent } from './types';
import { createBlock } from './utils';
import { focusBlock, isCursorAtStart, getCursorOffset } from './selection';
import { contentToText } from './InlineContent';

interface Props {
  block: BlockType;
  index: number;
  numberedIndex?: number;
}

export const BlockComponent = memo(function BlockComponent({ block, index, numberedIndex }: Props) {
  const { state, dispatch, customBlockRenderers } = useEditorContext();

  const handleContentChange = useCallback((content: InlineContent[]) => {
    dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content });
  }, [dispatch, block.id]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    const el = e.currentTarget as HTMLElement;

    // Enter in code block: insert newline (Shift+Enter for new block)
    if (block.type === 'codeBlock' && e.key === 'Enter' && !e.shiftKey) {
      // Allow default newline in code blocks
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const offset = getCursorOffset(el);
      const fullText = contentToText(block.content);
      const beforeText = fullText.slice(0, offset);
      const afterText = fullText.slice(offset);

      // For list items: if empty, convert to paragraph
      const isListType = ['bulletListItem', 'numberedListItem', 'checkListItem'].includes(block.type);
      if (isListType && !fullText) {
        dispatch({ type: 'TURN_INTO', id: block.id, blockType: 'paragraph' });
        return;
      }

      // Update current block with text before cursor
      const beforeContent: InlineContent[] = beforeText
        ? [{ type: 'text', text: beforeText, styles: {} }]
        : [];
      dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content: beforeContent });

      // Create new block: same type for list items, paragraph for others
      const newType = isListType ? block.type : 'paragraph';
      const newProps = block.type === 'checkListItem' ? { checked: false } : {};
      const afterContent: InlineContent[] = afterText
        ? [{ type: 'text', text: afterText, styles: {} }]
        : [];
      const newBlock = createBlock(newType, { content: afterContent, props: newProps });
      dispatch({ type: 'INSERT_BLOCK_AFTER', afterId: block.id, block: newBlock });
      focusBlock(newBlock.id, 'start');
    }

    if (e.key === 'Backspace' && isCursorAtStart(el)) {
      e.preventDefault();
      if (block.type !== 'paragraph') {
        dispatch({ type: 'TURN_INTO', id: block.id, blockType: 'paragraph' });
        return;
      }
      if (index === 0) return;
      const prevBlock = state.blocks[index - 1];
      if (prevBlock.type === 'childPage') return;

      const prevText = contentToText(prevBlock.content);
      const currentText = contentToText(block.content);
      const mergedContent: InlineContent[] = (prevText + currentText)
        ? [{ type: 'text', text: prevText + currentText, styles: {} }]
        : [];

      dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: prevBlock.id, content: mergedContent });
      dispatch({ type: 'DELETE_BLOCK', id: block.id });
      focusBlock(prevBlock.id, prevText.length);
    }

    // Tab in code block: insert 2 spaces
    if (block.type === 'codeBlock' && e.key === 'Tab') {
      e.preventDefault();
      document.execCommand('insertText', false, '  ');
      return;
    }

    if (e.key === 'ArrowUp' && isCursorAtStart(el)) {
      if (index > 0) {
        e.preventDefault();
        focusBlock(state.blocks[index - 1].id, 'end');
      }
    }

    if (e.key === 'ArrowDown') {
      const offset = getCursorOffset(el);
      const total = el.textContent?.length || 0;
      if (offset >= total && index < state.blocks.length - 1) {
        e.preventDefault();
        focusBlock(state.blocks[index + 1].id, 'start');
      }
    }
  }, [block, index, state.blocks, dispatch]);

  const handleToggleCheck = useCallback(() => {
    dispatch({ type: 'UPDATE_BLOCK_PROPS', id: block.id, props: { checked: !block.props.checked } });
  }, [dispatch, block.id, block.props.checked]);

  // Custom block renderer
  const customRenderer = customBlockRenderers[block.type];
  if (customRenderer) {
    return (
      <div className="quilt-block" data-block-id={block.id} data-type={block.type}>
        {customRenderer.render(block)}
      </div>
    );
  }

  const blockContent = (() => {
    switch (block.type) {
      case 'heading':
        return (
          <HeadingBlock
            block={block}
            onContentChange={handleContentChange}
            onKeyDown={handleKeyDown}
          />
        );
      case 'bulletListItem':
      case 'numberedListItem':
      case 'checkListItem':
        return (
          <ListItemBlock
            block={block}
            index={index}
            onContentChange={handleContentChange}
            onKeyDown={handleKeyDown}
            onToggleCheck={handleToggleCheck}
            numberedIndex={numberedIndex}
          />
        );
      case 'codeBlock':
        return (
          <CodeBlock
            block={block}
            onContentChange={handleContentChange}
            onKeyDown={handleKeyDown}
          />
        );
      case 'quote':
        return (
          <QuoteBlock
            block={block}
            onContentChange={handleContentChange}
            onKeyDown={handleKeyDown}
          />
        );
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

  const level = block.type === 'heading' ? block.props.level : undefined;

  return (
    <div
      className="quilt-block"
      data-block-id={block.id}
      data-type={block.type}
      data-level={level}
    >
      {blockContent}
    </div>
  );
});
