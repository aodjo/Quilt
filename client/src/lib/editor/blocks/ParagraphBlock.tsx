/**
 * ParagraphBlock - Standard text paragraph block.
 *
 * The default block type for general text content.
 * Shows placeholder text with slash command hints.
 */
import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

/**
 * Props for ParagraphBlock component.
 *
 * @property block - Block data containing content
 * @property onContentChange - Callback when content changes
 * @property onKeyDown - Keyboard event handler
 * @property onPasteMultiline - Handler for multiline paste
 */
interface Props {
  block: Block;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
}

/**
 * Renders a paragraph block with editable content.
 *
 * @param props - ParagraphBlock props
 * @returns Editable paragraph element
 */
export function ParagraphBlock({ block, onContentChange, onKeyDown, onPasteMultiline }: Props) {
  return (
    <EditableContent
      content={block.content}
      onChange={onContentChange}
      onKeyDown={onKeyDown}
      onPasteMultiline={onPasteMultiline}
      placeholder="AI 기능을 이용하려면 'Space', 명령을 사용하시려면 '/'를 입력하세요..."
      className="quilt-paragraph"
    />
  );
}
