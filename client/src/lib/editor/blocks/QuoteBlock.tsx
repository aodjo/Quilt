/**
 * QuoteBlock - Blockquote styled text block.
 *
 * Displays content with left border styling typical of quotes.
 */
import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';
import { useI18n } from '../../../i18n';

/**
 * Props for QuoteBlock component.
 *
 * @property block - Block data containing quote content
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
 * Renders a blockquote with styled content.
 *
 * @param props - QuoteBlock props
 * @returns Quote block with left border styling
 */
export function QuoteBlock({ block, onContentChange, onKeyDown, onPasteMultiline }: Props) {
  const { t } = useI18n();
  return (
    <div className="quilt-quote">
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        onPasteMultiline={onPasteMultiline}
        placeholder={t('placeholder.quote')}
        className="quilt-quote-content"
      />
    </div>
  );
}
