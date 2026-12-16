/**
 * HeadingBlock - Heading block with levels 1-4.
 *
 * Renders as styled heading text based on the level prop.
 * Uses level-specific placeholders and CSS classes.
 */
import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';
import { useI18n } from '../../../i18n';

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

const PLACEHOLDER_KEYS: Record<number, string> = {
  1: 'placeholder.heading1',
  2: 'placeholder.heading2',
  3: 'placeholder.heading3',
  4: 'placeholder.heading4',
};

/**
 * Renders a heading block with appropriate styling.
 *
 * @param props - HeadingBlock props
 * @returns Editable heading element
 */
export function HeadingBlock({ block, onContentChange, onKeyDown, onPasteMultiline }: Props) {
  const { t } = useI18n();
  const level = block.props.level || 1;
  return (
    <EditableContent
      content={block.content}
      onChange={onContentChange}
      onKeyDown={onKeyDown}
      onPasteMultiline={onPasteMultiline}
      placeholder={t(PLACEHOLDER_KEYS[level] || PLACEHOLDER_KEYS[1])}
      className={`quilt-heading quilt-heading-${level}`}
    />
  );
}
