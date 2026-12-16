/**
 * Block - Main block component that routes to specific block renderers.
 *
 * Handles block-level keyboard events, content changes, slash commands,
 * mention menus, and markdown shortcuts. Delegates rendering to
 * type-specific components (ParagraphBlock, HeadingBlock, etc.).
 */
import { useCallback, memo } from 'react';
import { flushSync } from 'react-dom';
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
import { duplicateTree, type MovePosition } from './blockTree';
import { useI18n } from '../../i18n';
import { EditableContent } from './EditableContent';
import { createBlock } from './utils';
import { focusBlock, focusBlockNow, isCursorAtStart, getCursorOffset } from './selection';
import { contentToText, splitContentAt, mergeContent } from './inline';

type Conversion = { type: BlockType['type']; props?: BlockType['props'] };
const blockKeys: Record<string, Conversion> = {
  Digit0: { type: 'paragraph' },
  Digit1: { type: 'heading', props: { level: 1 } },
  Digit2: { type: 'heading', props: { level: 2 } },
  Digit3: { type: 'heading', props: { level: 3 } },
  Digit4: { type: 'checkListItem', props: { checked: false } },
  Digit5: { type: 'bulletListItem' },
  Digit6: { type: 'numberedListItem' },
  Digit7: { type: 'toggle' },
};
const prefixes = new Map<string, Conversion>([
  ['#', blockKeys.Digit1], ['##', blockKeys.Digit2], ['###', blockKeys.Digit3],
  ['####', { type: 'heading', props: { level: 4 } }],
  ['-', blockKeys.Digit5], ['*', blockKeys.Digit5], ['+', blockKeys.Digit5],
  ['1.', blockKeys.Digit6], ['1)', blockKeys.Digit6],
  ['[]', blockKeys.Digit4], ['[x]', { type: 'checkListItem', props: { checked: true } }],
  ['|', { type: 'quote' }], ['>', blockKeys.Digit7],
  ['```', { type: 'codeBlock' }], ['$$', { type: 'mathBlock' }],
]);
const listTypes = new Set(['bulletListItem', 'numberedListItem', 'checkListItem']);
const canJoin = (block: BlockType | undefined) => block && !block.children?.length &&
  (listTypes.has(block.type) || ['paragraph', 'heading', 'quote'].includes(block.type));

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
    outline, closed, setClosed, toggleAll, setSelectedBlockIds,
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

  const { t } = useI18n();
  const { depth, parent, previous, listDepth } = outline.rows[index];
  const collapsed = closed.has(block.id);
  const addChild = useCallback((content: InlineContent[] = [], title = block.content) => {
    if (depth >= 63) return;
    const child = createBlock('paragraph', { content });
    flushSync(() => {
      setClosed(block.id, false);
      dispatch({ type: 'UPDATE_BLOCK', id: block.id,
        updates: { content: title, children: [child, ...block.children] } });
    });
    focusBlockNow(child.id, 0);
  }, [block, depth, dispatch, setClosed]);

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

      const selection = window.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
      if (!range || !el.contains(range.startContainer) || !el.contains(range.endContainer)) return;
      const replace = (ids: string[], blocks: BlockType[], target: string, offset: number) => {
        // Restore focus before another keystroke can reach the old editable.
        flushSync(() => dispatch({ type: 'REPLACE_BLOCK_RANGE', ids, blocks }));
        focusBlockNow(target, offset);
      };
      const convert = (conversion: Conversion, offset: number, content = block.content) => {
        const props = { ...block.props };
        if (conversion.type !== 'heading') delete props.level;
        if (conversion.type !== 'checkListItem') delete props.checked;
        replace([block.id], [{ ...block, type: conversion.type, props: { ...props, ...conversion.props }, content }],
          block.id, offset);
      };
      const move = (target: BlockType | undefined, position: MovePosition) => {
        if (!target) return;
        const offset = getCursorOffset(el);
        flushSync(() => {
          if (position === 'inside' || position === 'firstChild') setClosed(target.id, false);
          dispatch({ type: 'MOVE_BLOCK', fromId: block.id, toId: target.id, position });
        });
        focusBlockNow(block.id, offset);
      };
      const changeDepth = (out: boolean) => move(out ? parent : previous, out ? 'after' : 'inside');
      if ((e.metaKey || e.ctrlKey) && !slashMenu && !mentionMenu) {
        if (e.altKey && !e.shiftKey && e.code === 'KeyT') {
          e.preventDefault();
          let ancestor;
          for (let i = index - 1, level = depth; i >= 0 && level > 0; i--) {
            const row = outline.rows[i];
            if (row.depth >= level) continue;
            level = row.depth;
            if (row.block.type === 'toggle') ancestor = row;
          }
          flushSync(toggleAll);
          if (ancestor) focusBlockNow(ancestor.block.id, 'end');
          return;
        }
        if (!e.altKey && !e.shiftKey && e.code === 'KeyD') {
          e.preventDefault();
          const copy = duplicateTree(block);
          flushSync(() => {
            dispatch({ type: 'INSERT_BLOCK_AFTER', afterId: block.id, block: copy });
            if (collapsed) setClosed(copy.id, true);
            setSelectedBlockIds(new Set([copy.id]));
          });
          el.blur();
          return;
        }
        if (!e.altKey && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault();
          const up = e.key === 'ArrowUp';
          const adjacent = up ? previous : outline.rows[index].next;
          const into = adjacent && !closed.has(adjacent.id) &&
            (adjacent.type === 'toggle' || adjacent.children.length > 0);
          if (into) move(adjacent, up ? 'inside' : 'firstChild');
          else move(adjacent ?? parent, up ? 'before' : 'after');
          return;
        }
      }
      if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey && block.type !== 'codeBlock' &&
          !mentionMenu && !slashMenu) {
        e.preventDefault();
        changeDepth(e.shiftKey);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !slashMenu && !mentionMenu) {
        if (e.altKey && blockKeys[e.code] && block.type !== 'codeBlock') {
          e.preventDefault();
          const conversion = blockKeys[e.code];
          if (conversion.type !== block.type || conversion.props?.level !== block.props.level)
            convert(conversion, getCursorOffset(el));
          return;
        }
        if (!e.altKey && e.key === 'Enter' && block.type === 'toggle') {
          e.preventDefault();
          setClosed(block.id, !collapsed);
          return;
        }
        if (!e.altKey && e.key === 'Enter' && block.type === 'checkListItem') {
          e.preventDefault();
          dispatch({ type: 'UPDATE_BLOCK_PROPS', id: block.id, props: { checked: !block.props.checked } });
          return;
        }
      }

      if (e.key === ' ' && block.type === 'paragraph' && range.collapsed && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const offset = getCursorOffset(el);
        const match = prefixes.get(contentToText(block.content).slice(0, offset));
        if (match) {
          e.preventDefault();
          const [, rest] = splitContentAt(block.content, offset);
          convert(match, 0, rest);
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

        const isListType = listTypes.has(block.type);
        if (!fullText && parent && (isListType || block.type === 'toggle')) {
          changeDepth(true);
          return;
        }
        if (!fullText && (block.type === 'toggle' || isListType || block.type === 'heading' || block.type === 'quote')) {
          convert({ type: 'paragraph' }, 0);
          return;
        }
        const next = createBlock(isListType || block.type === 'toggle' ? block.type : 'paragraph', {
          props: block.type === 'checkListItem' ? { checked: false } : {},
        });
        if (block.type === 'toggle' && collapsed) setClosed(next.id, true);
        if (offset === 0 && range.collapsed && fullText) {
          replace([block.id], [next, block], block.id, 0);
          return;
        }
        const [before] = splitContentAt(block.content, offset);
        const [, after] = splitContentAt(block.content, offset + range.toString().length);
        if (block.type === 'toggle' && !collapsed) {
          addChild(after, before);
          return;
        }
        next.content = after;
        replace([block.id], [{ ...block, content: before }, next], next.id, 0);
        return;
      }

      if (e.key === 'Delete' && range.collapsed && getCursorOffset(el) === contentToText(block.content).length) {
        const next = outline.blocks[index + 1];
        if (!canJoin(block) || !canJoin(next) || outline.rows[index + 1]?.parent !== parent) return;
        e.preventDefault();
        replace([block.id, next.id], [{ ...block, content: mergeContent(block.content, next.content) }],
          block.id, contentToText(block.content).length);
        return;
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
        if (parent && (!previous || !contentToText(block.content))) {
          changeDepth(true);
          return;
        }
        if (block.type !== 'paragraph') {
          convert({ type: 'paragraph' }, 0);
          return;
        }
        if (index === 0) return;
        const prevBlock = previous;

        if (!prevBlock || !canJoin(prevBlock) || !canJoin(block)) return;
        // Merge content preserving styles
        const prevText = contentToText(prevBlock.content);
        const merged = mergeContent(prevBlock.content, block.content);

        replace([prevBlock.id, block.id], [{ ...prevBlock, content: merged }], prevBlock.id, prevText.length);
        return;
      }

      // Tab in code block: insert 2 spaces
      if (block.type === 'codeBlock' && e.key === 'Tab') {
        e.preventDefault();
        document.execCommand('insertText', false, '  ');
        return;
      }

      if (e.key === 'ArrowUp' && !e.shiftKey && isCursorAtStart(el)) {
        if (index > 0) {
          e.preventDefault();
          focusBlock(outline.blocks[index - 1].id, 'end');
        }
      }

      if (e.key === 'ArrowDown' && !e.shiftKey && range.collapsed) {
        const offset = getCursorOffset(el);
        const total = el.textContent?.length || 0;
        if (offset >= total && index < outline.blocks.length - 1) {
          e.preventDefault();
          focusBlock(outline.blocks[index + 1].id, 'start');
        }
      }
    },
    [block, index, outline, depth, parent, previous, collapsed, closed, setClosed, toggleAll, setSelectedBlockIds, addChild, dispatch, slashMenu, mentionMenu, openSlashMenu, closeSlashMenu],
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
      const [prefix] = splitContentAt(block.content, beforeCursor.length);
      const [, suffix] = splitContentAt(block.content, contentToText(block.content).length - afterCursor.length);
      const blocks = lines.map((line, i) => {
        const text: InlineContent[] = line ? [{ type: 'text', text: line, styles: {} }] : [];
        if (!i) return { ...block, content: mergeContent(prefix, text) };
        return createBlock('paragraph', { content: i === lines.length - 1 ? mergeContent(text, suffix) : text });
      });
      flushSync(() => dispatch({ type: 'REPLACE_BLOCK_RANGE', ids: [block.id], blocks }));
      focusBlockNow(blocks[blocks.length - 1].id, lines[lines.length - 1].length);
    },
    [block, dispatch],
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
            listDepth={listDepth}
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
      case 'toggle':
        return <>
          <div className="quilt-toggle">
            <button type="button" className="quilt-toggle-arrow" aria-expanded={!collapsed}
              aria-label={t(collapsed ? 'toggle.open' : 'toggle.close')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setClosed(block.id, !collapsed)} />
            <EditableContent content={block.content} onChange={handleContentChange} onKeyDown={handleKeyDown}
              onPasteMultiline={handlePasteMultiline} placeholder={t('placeholder.toggle')} className="quilt-list-content" />
          </div>
          {!collapsed && !block.children.length && depth < 63 && (
            <button type="button" className="quilt-toggle-empty" onClick={() => addChild()}>{t('toggle.empty')}</button>
          )}
        </>;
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
      depth={depth}
      level={level}
      slashActive={slashMenu?.blockId === block.id}
    >
      {blockContent}
    </BlockWrapper>
  );
});
