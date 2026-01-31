import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
}

const PLACEHOLDERS: Record<number, string> = {
  1: '제목 1',
  2: '제목 2',
  3: '제목 3',
};

export function HeadingBlock({ block, onContentChange, onKeyDown, onPasteMultiline }: Props) {
  const level = block.props.level || 1;
  return (
    <EditableContent
      content={block.content}
      onChange={onContentChange}
      onKeyDown={onKeyDown}
      onPasteMultiline={onPasteMultiline}
      placeholder={PLACEHOLDERS[level]}
      className={`quilt-heading quilt-heading-${level}`}
    />
  );
}
