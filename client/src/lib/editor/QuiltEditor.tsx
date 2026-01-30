import { EditorProvider } from './EditorContext';
import { BlockList } from './BlockList';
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
      </div>
    </EditorProvider>
  );
}
