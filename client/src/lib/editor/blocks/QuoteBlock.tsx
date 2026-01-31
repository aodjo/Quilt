import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
}

export function QuoteBlock({ block, onContentChange, onKeyDown, onPasteMultiline }: Props) {
  return (
    <div className="quilt-quote">
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        onPasteMultiline={onPasteMultiline}
        placeholder="인용문"
        className="quilt-quote-content"
      />
    </div>
  );
}
