/**
 * HeadingBlock - Heading block with levels 1-3.
 *
 * Renders as styled heading text based on the level prop.
 * Uses level-specific placeholders and CSS classes.
 */
import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

/**
 * Props for HeadingBlock component.
 *
 * @property block - Block data with level in props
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

/** Placeholder text for each heading level. */
const PLACEHOLDERS: Record<number, string> = {
  1: '제목 1',
  2: '제목 2',
  3: '제목 3',
};

/**
 * Renders a heading block with appropriate styling.
 *
 * @param props - HeadingBlock props
 * @returns Editable heading element
 */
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
