import { useCallback } from 'react';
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
  const { openFormatToolbar, closeFormatToolbar, formatToolbar } = useEditorContext();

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

  return (
    <div className="quilt-editor" data-theme={theme} onMouseUp={handleMouseUp}>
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
