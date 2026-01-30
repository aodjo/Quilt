import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
}

export function ParagraphBlock({ block, onContentChange, onKeyDown }: Props) {
  return (
    <EditableContent
      content={block.content}
      onChange={onContentChange}
      onKeyDown={onKeyDown}
      placeholder="내용을 입력하세요..."
      className="quilt-paragraph"
    />
  );
}
