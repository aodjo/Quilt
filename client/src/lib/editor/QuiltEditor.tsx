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
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'z' && e.shiftKey) {
        e.preventDefault();
        redo();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'y') {
        e.preventDefault();
        redo();
      }
    };

    el.addEventListener('keydown', handleKeyDown);
    return () => el.removeEventListener('keydown', handleKeyDown);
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
