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
        // Ctrl+A: first → select within block (native), second → select all blocks
        const sel = window.getSelection();
        if (!sel) return;

        const editables = el.querySelectorAll('[data-block-id] [contenteditable]');
        if (editables.length === 0) return;

        const currentEditable = target.closest?.('[contenteditable]') as HTMLElement;
        const inEditor = currentEditable && el.contains(currentEditable);
        const textLen = currentEditable?.textContent?.length || 0;
        const alreadyFullySelected = inEditor && (
          textLen === 0 ||
          (!sel.isCollapsed && sel.toString().length >= textLen)
        );

        if (alreadyFullySelected || !inEditor) {
          // Second Ctrl+A or not in any editable → select all blocks
          e.preventDefault();
          // Blur focused contentEditable so browser doesn't reclaim selection
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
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
        // else: first Ctrl+A — let native handle single-block select all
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
