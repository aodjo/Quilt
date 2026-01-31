import { EditorProvider } from './EditorContext';
import { BlockList } from './BlockList';
import { ContextMenu } from './ContextMenu';
import { SlashMenu } from './SlashMenu';
import { AiToolbar } from './AiToolbar';
import type { QuiltEditorProps } from './types';
import './editor.css';

export function QuiltEditor({
  initialBlocks,
  onChange,
  theme = 'light',
  customBlockRenderers,
}: QuiltEditorProps) {
  return (
    <EditorProvider
      initialBlocks={initialBlocks}
      onChange={onChange}
      customBlockRenderers={customBlockRenderers}
    >
      <div className="quilt-editor" data-theme={theme}>
        <BlockList />
        <ContextMenu />
        <SlashMenu />
        <AiToolbar />
      </div>
    </EditorProvider>
  );
}
