import { useCallback, useRef, useEffect } from 'react';
import { EditorProvider, useEditorContext } from './EditorContext';
import { BlockList } from './BlockList';
import { ContextMenu } from './ContextMenu';
import { SlashMenu } from './SlashMenu';
import { MentionMenu } from './MentionMenu';
import { FormatToolbar } from './FormatToolbar';
import type { QuiltEditorProps } from './types';
import 'katex/dist/katex.min.css';
import './editor.css';

function EditorInner({ theme }: { theme: string }) {
  const { openFormatToolbar, closeFormatToolbar, formatToolbar, undo, redo } = useEditorContext();
  const editorRef = useRef<HTMLDivElement>(null);

  const handleMouseUp = useCallback(() => {
    // Small delay to let selection settle
    requestAnimationFrame(() => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        openFormatToolbar(
          rect.left + rect.width / 2,
          rect.top - 8,
        );
      } else if (!formatToolbar) {
        // Don't close if toolbar is already open (prevents closing from toolbar interactions)
      } else {
        closeFormatToolbar();
      }
    });
  }, [openFormatToolbar, closeFormatToolbar, formatToolbar]);

  // Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y for undo/redo
  // Attached to document so it works even when focus is on body
  // (e.g. after using format toolbar or context menu to change block type)
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // Only handle when focus is within the editor or on body (after menu interactions)
      if (!el.contains(target) && target !== document.body) return;
      // Skip if inside a modal input
      if (target.closest('input, textarea, [role="dialog"]')) return;

      const isZ = e.key === 'z' || e.key === 'Z' || e.code === 'KeyZ';
      const isY = e.key === 'y' || e.key === 'Y' || e.code === 'KeyY';
      const isA = e.key === 'a' || e.key === 'A' || e.code === 'KeyA';

      if ((e.ctrlKey || e.metaKey) && isZ && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((e.ctrlKey || e.metaKey) && isZ && e.shiftKey) {
        e.preventDefault();
        redo();
      } else if ((e.ctrlKey || e.metaKey) && isY) {
        e.preventDefault();
        redo();
      } else if ((e.ctrlKey || e.metaKey) && isA && !e.shiftKey) {
        // Ctrl+A: if current block is already fully selected (or empty), select all blocks
        const sel = window.getSelection();
        if (!sel) return;

        const editables = el.querySelectorAll('[data-block-id] [contenteditable]');
        if (editables.length <= 1) return; // single block — let native handle

        const currentEditable = target.closest?.('[contenteditable]') as HTMLElement;
        const isEmpty = (currentEditable?.textContent?.length || 0) === 0;
        const isFullySelected = currentEditable && el.contains(currentEditable) && (
          isEmpty ||
          (!sel.isCollapsed && sel.toString().length >= (currentEditable.textContent?.length || 0))
        );
        const noEditableFocused = !currentEditable || !el.contains(currentEditable);

        if (isFullySelected || noEditableFocused) {
          e.preventDefault();
          const first = editables[0];
          const last = editables[editables.length - 1];
          try {
            sel.setBaseAndExtent(first, 0, last, last.childNodes.length);
          } catch {
            const range = document.createRange();
            range.setStart(first, 0);
            range.setEnd(last, last.childNodes.length);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        // else: let native Ctrl+A handle single-block selection first
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [undo, redo]);

  return (
    <div ref={editorRef} className="quilt-editor" data-theme={theme} onMouseUp={handleMouseUp}>
      <BlockList />
      <ContextMenu />
      <SlashMenu />
      <MentionMenu />
      <FormatToolbar />
    </div>
  );
}

export function QuiltEditor({
  initialBlocks,
  onChange,
  theme = 'light',
  customBlockRenderers,
  mentionPages,
}: QuiltEditorProps) {
  return (
    <EditorProvider
      initialBlocks={initialBlocks}
      onChange={onChange}
      customBlockRenderers={customBlockRenderers}
      mentionPages={mentionPages}
    >
      <EditorInner theme={theme} />
    </EditorProvider>
  );
}
