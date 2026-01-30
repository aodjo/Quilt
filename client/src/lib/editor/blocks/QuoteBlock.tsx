import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
}

export function QuoteBlock({ block, onContentChange, onKeyDown }: Props) {
  return (
    <div className="quilt-quote">
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        placeholder="인용문"
        className="quilt-quote-content"
      />
    </div>
  );
}
