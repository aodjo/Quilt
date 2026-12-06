/**
 * Block - Main block component that routes to specific block renderers.
 *
 * Handles block-level keyboard events, content changes, slash commands,
 * mention menus, and markdown shortcuts. Delegates rendering to
 * type-specific components (ParagraphBlock, HeadingBlock, etc.).
 */
import { useCallback, memo } from 'react';
import { useEditorContext } from './EditorContext';
import { BlockWrapper } from './BlockWrapper';
import { ParagraphBlock } from './blocks/ParagraphBlock';
import { HeadingBlock } from './blocks/HeadingBlock';
import { ListItemBlock } from './blocks/ListItemBlock';
import { CodeBlock } from './blocks/CodeBlock';
import { QuoteBlock } from './blocks/QuoteBlock';
import { MathBlock } from './blocks/MathBlock';
import { UrlEmbedBlock } from './blocks/UrlEmbedBlock';
import { LinkedDatabaseBlock } from '../../components/database/LinkedDatabaseBlock';
import type { Block as BlockType, InlineContent } from './types';
import { createBlock } from './utils';
import { focusBlock, isCursorAtStart, getCursorOffset } from './selection';
import { contentToText, splitContentAt, mergeContent } from './inline';

/**
 * Props for the BlockComponent.
 *
 * @property block - The block data to render
 * @property index - Position of this block in the blocks array
 * @property numberedIndex - Optional index for numbered list items
 */
interface Props {
  block: BlockType;
  index: number;
  numberedIndex?: number;
}

/**
 * Renders a block based on its type with full editing support.
 *
 * Features:
 * - Slash commands (/) for block type conversion
 * - AI menu (space on empty block) for AI operations
 * - Markdown shortcuts (# for heading, - for bullet, etc.)
 * - Mention detection and menu (@username)
 * - Enter to split blocks, Backspace to merge
 * - Arrow navigation between blocks
 * - Custom block renderer support
 *
 * @param props - BlockComponent props
 * @returns Block wrapped in BlockWrapper with appropriate renderer
 */
export const BlockComponent = memo(function BlockComponent({ block, index, numberedIndex }: Props) {
  const {
    state,
    dispatch,
    customBlockRenderers,
    slashMenu,
    openSlashMenu,
    closeSlashMenu,
    mentionMenu,
    openMentionMenu,
    updateMentionFilter,
    closeMentionMenu,
    setLinkedDatabaseAnchor,
  } = useEditorContext();

  /**
   * Handles content changes from the editable area.
   *
   * Updates block content and manages slash menu / mention menu state
   * based on content changes. Detects @ triggers for mention menu.
   *
   * @param content - New inline content array
   */
  const handleContentChange = useCallback(
    (content: InlineContent[]) => {
      // The query lives in the menu, not in persisted document content.
      const text = contentToText(content);
      if (!slashMenu && !contentToText(block.content) && (text === '/' || text === ' ')) {
        // Fallback: keydown didn't catch the trigger — clear it and open menu
        const el = document.querySelector(
          `[data-block-id="${block.id}"] [contenteditable]`,
        ) as HTMLElement;
        if (el) {
          const rect = el.getBoundingClientRect();
          const mode = text === '/' ? 'blocks' : 'ai';
          // Native input has already inserted the trigger. The logical block is
          // empty, so React may skip a DOM refresh for the identical empty value.
          el.replaceChildren();
          dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content: [] });
          openSlashMenu(block.id, rect.left, rect.bottom + 4, mode);
          return;
        }
      }
      dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content });

      // Mention menu detection: find @ before cursor
      const el = document.querySelector(
        `[data-block-id="${block.id}"] [contenteditable]`,
      ) as HTMLElement;
      if (el) {
        const cursorOffset = getCursorOffset(el);
        const textBeforeCursor = text.slice(0, cursorOffset);
        const atIdx = textBeforeCursor.lastIndexOf('@');

        if (atIdx !== -1) {
          const query = textBeforeCursor.slice(atIdx + 1);
          const hasSpace = query.includes(' ');

          if (!hasSpace) {
            if (!mentionMenu || mentionMenu.blockId !== block.id) {
              // Position near cursor
              const sel = window.getSelection();
              let menuX = el.getBoundingClientRect().left;
              let menuY = el.getBoundingClientRect().bottom + 4;
              if (sel && sel.rangeCount > 0) {
                const rangeRect = sel.getRangeAt(0).getBoundingClientRect();
                if (rangeRect.height > 0) {
                  menuX = rangeRect.left;
                  menuY = rangeRect.bottom + 4;
                }
              }
              openMentionMenu(block.id, menuX, menuY, atIdx);
            }
            updateMentionFilter(query);
          } else if (mentionMenu && mentionMenu.blockId === block.id) {
            closeMentionMenu();
          }
        } else if (mentionMenu && mentionMenu.blockId === block.id) {
          closeMentionMenu();
        }
      }
    },
    [
      dispatch,
      block.id,
      block.content,
      slashMenu,
      openSlashMenu,
      mentionMenu,
      openMentionMenu,
      updateMentionFilter,
      closeMentionMenu,
    ],
  );

  /**
   * Handles keyboard events for block-level navigation and editing.
   *
   * Supports:
   * - Slash/space for command menus
   * - Markdown shortcuts (# heading, - bullet, > quote, etc.)
   * - Enter to split blocks or close menus
   * - Backspace to merge blocks or convert to paragraph
   * - Arrow keys for block navigation
   * - Tab for code block indentation
   *
   * @param e - Keyboard event from the editable element
   */
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      const el = e.currentTarget as HTMLElement;

      // Switch from blocks menu to AI menu on Space
      if (
        e.key === ' ' &&
        slashMenu &&
        !slashMenu.filter &&
        slashMenu.blockId === block.id &&
        slashMenu.mode === 'blocks'
      ) {
        e.preventDefault();
        dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content: [] });
        openSlashMenu(block.id, slashMenu.x, slashMenu.y, 'ai');
        return;
      }

      // Markdown shortcuts on Space (e.g., "# " → heading)
      if (e.key === ' ' && block.type === 'paragraph') {
        const text = contentToText(block.content);
        const shortcuts: Record<
          string,
          { type: import('./types').BlockType; props?: Partial<import('./types').BlockProps> }
        > = {
          '#': { type: 'heading', props: { level: 1 } },
          '##': { type: 'heading', props: { level: 2 } },
          '###': { type: 'heading', props: { level: 3 } },
          '####': { type: 'heading', props: { level: 3 } },
          '-': { type: 'bulletListItem' },
          '*': { type: 'bulletListItem' },
          '1.': { type: 'numberedListItem' },
          '[]': { type: 'checkListItem', props: { checked: false } },
          '[x]': { type: 'checkListItem', props: { checked: true } },
          '>': { type: 'quote' },
          '```': { type: 'codeBlock' },
          $$: { type: 'mathBlock' },
        };
        const match = shortcuts[text];
        if (match) {
          e.preventDefault();
          dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content: [] });
          dispatch({ type: 'TURN_INTO', id: block.id, blockType: match.type, props: match.props });
          requestAnimationFrame(() => {
            const target = document.querySelector(
              `[data-block-id="${block.id}"] [contenteditable]`,
            ) as HTMLElement;
            target?.focus();
          });
          return;
        }
      }

      // Slash/AI menu: eat trigger character on empty blocks
      if ((e.key === '/' || e.key === ' ') && !slashMenu) {
        const text = contentToText(block.content);
        if (!text) {
          e.preventDefault();
          const target = document.querySelector(
            `[data-block-id="${block.id}"] [contenteditable]`,
          ) as HTMLElement;
          if (target) {
            const rect = target.getBoundingClientRect();
            openSlashMenu(block.id, rect.left, rect.bottom + 4, e.key === '/' ? 'blocks' : 'ai');
          }
          return;
        }
      }

      // Enter in code block: insert newline (Shift+Enter for new block)
      if (block.type === 'codeBlock' && e.key === 'Enter' && !e.shiftKey) {
        // Allow default newline in code blocks
        return;
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        // Close slash menu if open (no matching items)
        if (slashMenu && slashMenu.blockId === block.id) {
          e.preventDefault();
          closeSlashMenu();
          return;
        }
        e.preventDefault();
        const offset = getCursorOffset(el);
        const fullText = contentToText(block.content);

        // For list items: if empty, convert to paragraph
        const isListType = ['bulletListItem', 'numberedListItem', 'checkListItem'].includes(
          block.type,
        );
        if (isListType && !fullText) {
          dispatch({ type: 'TURN_INTO', id: block.id, blockType: 'paragraph' });
          return;
        }

        // Split content at cursor position, preserving styles
        const [beforeContent, afterContent] = splitContentAt(block.content, offset);

        // Update current block with content before cursor
        dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content: beforeContent });

        // Create new block: same type for list items, paragraph for others
        const newType = isListType ? block.type : 'paragraph';
        const newProps = block.type === 'checkListItem' ? { checked: false } : {};
        const newBlock = createBlock(newType, { content: afterContent, props: newProps });
        dispatch({ type: 'INSERT_BLOCK_AFTER', afterId: block.id, block: newBlock });
        focusBlock(newBlock.id, 'start');
      }

      // Close slash menu on Backspace at block start
      if (
        e.key === 'Backspace' &&
        slashMenu &&
        slashMenu.blockId === block.id &&
        isCursorAtStart(el)
      ) {
        e.preventDefault();
        closeSlashMenu();
        return;
      }

      if (e.key === 'Backspace' && isCursorAtStart(el)) {
        e.preventDefault();
        if (block.type !== 'paragraph') {
          dispatch({ type: 'TURN_INTO', id: block.id, blockType: 'paragraph' });
          return;
        }
        if (index === 0) return;
        const prevBlock = state.blocks[index - 1];

        // Merge content preserving styles
        const prevText = contentToText(prevBlock.content);
        const merged = mergeContent(prevBlock.content, block.content);

        dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: prevBlock.id, content: merged });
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
    },
    [block, index, state.blocks, dispatch, slashMenu, openSlashMenu, closeSlashMenu],
  );

  /**
   * Handles pasting of multiline text.
   *
   * First line merges with text before cursor in current block.
   * Subsequent lines create new paragraph blocks.
   * Last line includes text after cursor.
   *
   * @param beforeCursor - Text before cursor in current block
   * @param lines - Array of pasted text lines
   * @param afterCursor - Text after cursor in current block
   */
  const handlePasteMultiline = useCallback(
    (beforeCursor: string, lines: string[], afterCursor: string) => {
      // First line merges with text before cursor
      const firstLineText = beforeCursor + lines[0];
      const firstContent: InlineContent[] = firstLineText
        ? [{ type: 'text', text: firstLineText, styles: {} }]
        : [];
      dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: block.id, content: firstContent });

      // Middle lines + last line become new blocks
      let lastBlockId = block.id;
      for (let i = 1; i < lines.length; i++) {
        const isLast = i === lines.length - 1;
        const lineText = isLast ? lines[i] + afterCursor : lines[i];
        const lineContent: InlineContent[] = lineText
          ? [{ type: 'text', text: lineText, styles: {} }]
          : [];
        const newBlock = createBlock('paragraph', { content: lineContent });
        dispatch({ type: 'INSERT_BLOCK_AFTER', afterId: lastBlockId, block: newBlock });
        lastBlockId = newBlock.id;
      }

      // Focus the last created block
      focusBlock(
        lastBlockId,
        lastBlockId === block.id ? firstLineText.length : lines[lines.length - 1].length,
      );
    },
    [block.id, dispatch],
  );

  /**
   * Toggles the checked state of a checkListItem block.
   *
   * Inverts the current checked property value.
   */
  const handleToggleCheck = useCallback(() => {
    dispatch({
      type: 'UPDATE_BLOCK_PROPS',
      id: block.id,
      props: { checked: !block.props.checked },
    });
  }, [dispatch, block.id, block.props.checked]);

  // Custom block renderer
  const customRenderer = customBlockRenderers[block.type];
  if (customRenderer) {
    return (
      <BlockWrapper blockId={block.id} blockType={block.type}>
        {customRenderer.render(block)}
      </BlockWrapper>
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
            onPasteMultiline={handlePasteMultiline}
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
            onPasteMultiline={handlePasteMultiline}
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
            onPropsChange={(props) => dispatch({ type: 'UPDATE_BLOCK_PROPS', id: block.id, props })}
          />
        );
      case 'quote':
        return (
          <QuoteBlock
            block={block}
            onContentChange={handleContentChange}
            onKeyDown={handleKeyDown}
            onPasteMultiline={handlePasteMultiline}
          />
        );
      case 'mathBlock':
        return (
          <MathBlock
            block={block}
            onPropsChange={(props) => dispatch({ type: 'UPDATE_BLOCK_PROPS', id: block.id, props })}
          />
        );
      case 'urlEmbed':
        return (
          <UrlEmbedBlock
            block={block}
            onPropsChange={(props) => dispatch({ type: 'UPDATE_BLOCK_PROPS', id: block.id, props })}
          />
        );
      case 'linkedDatabase':
        return <LinkedDatabaseBlock key={block.props.linkedViewId} linkId={block.props.linkedViewId} display={block.props.linkedDisplay}
          onConnectSource={!block.props.linkedViewId && setLinkedDatabaseAnchor ? () => setLinkedDatabaseAnchor(block.id) : undefined} />;
      case 'paragraph':
      default:
        return (
          <ParagraphBlock
            block={block}
            onContentChange={handleContentChange}
            onKeyDown={handleKeyDown}
            onPasteMultiline={handlePasteMultiline}
          />
        );
    }
  })();

  const level = block.type === 'heading' ? block.props.level : undefined;

  return (
    <BlockWrapper
      blockId={block.id}
      blockType={block.type}
      level={level}
      slashActive={slashMenu?.blockId === block.id}
    >
      {blockContent}
    </BlockWrapper>
  );
});
