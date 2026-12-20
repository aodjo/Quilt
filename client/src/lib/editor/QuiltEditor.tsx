/**
 * QuiltEditor - Main entry point component for the block editor.
 *
 * Wraps all editor functionality including the block list, menus,
 * and format toolbar. Provides context for all child components.
 */
import { useCallback, useRef, useEffect } from 'react';
import { EditorProvider, useEditorContext } from './EditorContext';
import { useChildPageCommand } from './useChildPageCommand';
import { useI18n } from '../../i18n';
import { BlockList } from './BlockList';
import { ContextMenu } from './ContextMenu';
import { SlashMenu } from './SlashMenu';
import { MentionMenu } from './MentionMenu';
import { FormatToolbar } from './FormatToolbar';
import type { QuiltEditorProps } from './types';
import { LinkedDatabasePicker } from '../../components/database/LinkedDatabasePicker';
import { RowTextCommentHighlights } from '../../components/database/RowTextCommentHighlights';
import { createBlock } from './utils';
import { useRowTextCommentShortcut } from './rowTextCommentSelection';
import { focusBlock, focusBlockNow } from './selection';
import { flushSync } from 'react-dom';
import 'katex/dist/katex.min.css';
import './editor.css';

/**
 * Inner editor component that requires EditorProvider context.
 *
 * Handles text selection for format toolbar and keyboard shortcuts
 * for undo/redo operations.
 *
 * @param props.theme - Color theme ('light' or 'dark')
 * @returns Editor UI with block list and overlay menus
 */
function EditorInner({ theme, childPages, linkedDatabasePageId, onCreateDatabase, collaboration }: {
  theme: string;
  childPages?: QuiltEditorProps['childPages'];
  linkedDatabasePageId?: string;
  onCreateDatabase?: QuiltEditorProps['onCreateDatabase'];
  collaboration?: QuiltEditorProps['collaboration'];
}) {
  const { openFormatToolbar, closeFormatToolbar, formatToolbar, undo, redo, dispatch, outline,
    linkedDatabaseAnchor, setLinkedDatabaseAnchor } = useEditorContext();
  const { t } = useI18n();
  const editorRef = useRef<HTMLDivElement>(null);
  const child = useChildPageCommand(childPages, editorRef);
  useRowTextCommentShortcut(editorRef, collaboration, closeFormatToolbar);
  const dismissPicker = () => {
    setLinkedDatabaseAnchor?.(undefined);
    if (!linkedDatabaseAnchor) return;
    const index = outline.blocks.findIndex(({ id }) => id === linkedDatabaseAnchor);
    const next = index < 0 ? undefined : outline.blocks[index + 1];
    requestAnimationFrame(() => {
      const placeholder = editorRef.current?.querySelector<HTMLButtonElement>(
        `[data-block-id="${CSS.escape(linkedDatabaseAnchor)}"] [data-connect-database]`,
      );
      if (placeholder) placeholder.focus();
      else if (next) focusBlock(next.id, 'start');
    });
  };
  const addDatabasePlaceholder = (beforeId: string) => {
    const block = createBlock('linkedDatabase');
    dispatch({ type: 'INSERT_LINKED_VIEW', beforeId, block, trailing: createBlock('paragraph') });
    setLinkedDatabaseAnchor?.(block.id);
  };

  /**
   * Handles mouse up to show format toolbar on text selection.
   *
   * Uses requestAnimationFrame to let the selection settle before
   * checking if there's a non-empty text selection.
   */
  const handleMouseUp = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as Node;
      // Menu clicks must not open a toolbar for a later keyboard selection.
      if (target instanceof Element && target.closest('.quilt-context-menu, .quilt-drag-handle')) return;
      // Small delay to let selection settle
      requestAnimationFrame(() => {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim()) {
          const range = sel.getRangeAt(0);
          const rect = range.getBoundingClientRect();
          openFormatToolbar(rect.left + rect.width / 2, rect.top - 8);
        } else if (formatToolbar) {
          // Only close if click was outside the toolbar or AI panel
          const toolbar = document.querySelector('.quilt-format-toolbar');
          const aiPanel = document.querySelector('.quilt-ai-panel');
          if ((toolbar && toolbar.contains(target)) || (aiPanel && aiPanel.contains(target))) {
            // Click was inside toolbar or AI panel - don't close
          } else {
            closeFormatToolbar();
          }
        }
      });
    },
    [openFormatToolbar, closeFormatToolbar, formatToolbar],
  );

  /**
   * Effect: Sets up global keyboard shortcuts for undo/redo.
   *
   * Handles Ctrl+Z (undo) and Ctrl+Shift+Z/Ctrl+Y (redo).
   * Attached to document to work even when focus is on body.
   */
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // Only handle when focus is within the editor or on body (after menu interactions)
      if (!el.contains(target) && target !== document.body) return;
      // Skip if inside a modal input
      if (
        target.closest('input, textarea, select, dialog') ||
        (target.closest('[role="dialog"]') && !target.closest('.qdb-row-detail .quilt-editor'))
      )
        return;

      // If editing starts after selection, hide floating format toolbar immediately.
      const isEditingKey =
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key.length === 1 ||
          e.key === 'Backspace' ||
          e.key === 'Delete' ||
          e.key === 'Enter' ||
          e.key === 'Tab' ||
          e.key === 'Process');
      const collapsesSelection = !e.shiftKey && !e.isComposing && !e.altKey &&
        (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') &&
        !target.closest('.quilt-format-toolbar, .quilt-ai-panel');
      if (formatToolbar && (isEditingKey || collapsesSelection)) {
        closeFormatToolbar();
      }

      const isZ = e.key === 'z' || e.key === 'Z' || e.code === 'KeyZ';
      const isY = e.key === 'y' || e.key === 'Y' || e.code === 'KeyY';

      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey ||
          !(e.ctrlKey || e.metaKey) || !(isZ || isY)) return;
      e.preventDefault();
      const editable = target.closest('.quilt-editable');
      const list = editable?.closest('.quilt-block-list');
      const index = list && Array.from(list.children).indexOf(editable!.closest('.quilt-block')!);
      flushSync(isY || e.shiftKey ? redo : undo);
      // A history step can remove the focused block. Keep the next keystroke
      // inside this editor instead of leaving focus on the document body.
      if (list && index != null && index >= 0 && !editable?.isConnected && document.activeElement === document.body) {
        const rows = list.querySelectorAll<HTMLElement>(':scope > .quilt-block');
        const replacement = rows[Math.min(index, rows.length - 1)];
        if (replacement?.dataset.blockId) focusBlockNow(replacement.dataset.blockId, 'end');
      }
    };

    const handleBeforeInput = (e: Event) => {
      const evt = e as InputEvent;
      const target = evt.target as HTMLElement | null;
      if (!target) return;
      if (!el.contains(target)) return;
      if (
        target.closest('input, textarea, select, dialog') ||
        (target.closest('[role="dialog"]') && !target.closest('.qdb-row-detail .quilt-editor'))
      )
        return;
      if (formatToolbar) {
        closeFormatToolbar();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('beforeinput', handleBeforeInput);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('beforeinput', handleBeforeInput);
    };
  }, [undo, redo, formatToolbar, closeFormatToolbar]);

  return (
    <div ref={editorRef} className="quilt-editor" data-theme={theme} onMouseUp={handleMouseUp} onKeyDown={child.onKeyDown}>
      {child.busy && <p role="status" className="document-database-creation-status">{t('editor.creatingChild')}</p>}
      {child.error && <p role="alert" className="document-database-creation-status">{child.error}</p>}
      <BlockList />
      <ContextMenu />
      <SlashMenu
        onCreateChild={child.insert}
        onLinkedDatabase={linkedDatabasePageId ? addDatabasePlaceholder : undefined}
        onCreateDatabase={onCreateDatabase}
      />
      {linkedDatabasePageId && linkedDatabaseAnchor && (
        <LinkedDatabasePicker
          key={linkedDatabaseAnchor}
          pageId={linkedDatabasePageId}
          anchorId={linkedDatabaseAnchor}
          onClose={dismissPicker}
          onConnect={(id) => {
            if (!collaboration) dispatch({ type: 'UPDATE_BLOCK_PROPS', id: linkedDatabaseAnchor, props: { linkedViewId: id } });
          }}
          onCreateEmpty={onCreateDatabase ? () => {
            dismissPicker();
            onCreateDatabase(linkedDatabaseAnchor, 'inline', { waitForSave: true });
          } : undefined}
        />
      )}
      <MentionMenu />
      <FormatToolbar editorRef={editorRef} collaboration={collaboration} />
      <RowTextCommentHighlights rootRef={editorRef} collaboration={collaboration} />
    </div>
  );
}

/**
 * Main QuiltEditor component - the public API for the block editor.
 *
 * Wraps the editor in a context provider with the initial configuration.
 * All editor state and functionality is managed internally.
 *
 * @param props - QuiltEditorProps including initial blocks and callbacks
 * @returns Complete block editor with all features enabled
 */
export function QuiltEditor({
  initialBlocks,
  childPages,
  linkedDatabasePageId,
  onCreateDatabase,
  collaboration,
  onChange,
  theme = 'light',
  customBlockRenderers,
  mentionPages,
}: QuiltEditorProps) {
  return (
    <EditorProvider
      initialBlocks={initialBlocks}
      collaboration={collaboration}
      canLinkDatabase={!!linkedDatabasePageId}
      onChange={onChange}
      customBlockRenderers={customBlockRenderers}
      mentionPages={mentionPages}
    >
      <EditorInner
        childPages={childPages}
        theme={theme}
        linkedDatabasePageId={linkedDatabasePageId}
        onCreateDatabase={onCreateDatabase}
        collaboration={collaboration}
      />
    </EditorProvider>
  );
}
