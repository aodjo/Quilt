import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
}

export function ParagraphBlock({ block, onContentChange, onKeyDown, onPasteMultiline }: Props) {
  return (
    <EditableContent
      content={block.content}
      onChange={onContentChange}
      onKeyDown={onKeyDown}
      onPasteMultiline={onPasteMultiline}
      placeholder="AI 기능을 이용하려면 'Space'를, 명령을 사용하시려면 '/'를 입력하세요..."
      className="quilt-paragraph"
    />
  );
}
