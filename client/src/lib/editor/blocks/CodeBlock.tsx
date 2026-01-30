import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
}

export function CodeBlock({ block, onContentChange, onKeyDown }: Props) {
  return (
    <div className="quilt-code-block">
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        placeholder="코드를 입력하세요..."
        tag="pre"
        className="quilt-code-content"
      />
    </div>
  );
}
