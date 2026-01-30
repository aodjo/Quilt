import { useEditorContext } from './EditorContext';
import { BlockComponent } from './Block';

export function BlockList() {
  const { state } = useEditorContext();

  return (
    <div className="quilt-block-list">
      {state.blocks.map((block, index) => (
        <BlockComponent key={block.id} block={block} index={index} />
      ))}
    </div>
  );
}
