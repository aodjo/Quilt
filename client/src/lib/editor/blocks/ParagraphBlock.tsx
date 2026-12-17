/**
 * ParagraphBlock - Standard text paragraph block.
 *
 * The default block type for general text content.
 * Shows placeholder text with slash command hints.
 */
import { Link } from 'react-router-dom';
import { FileText } from 'lucide-react';
import { PageIconMark } from '../../../components/PageIconMark';
import { useEditorContext } from '../EditorContext';
import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';
import { useI18n } from '../../../i18n';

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
  const { t } = useI18n();
  const { mentionPages } = useEditorContext();
  const only = block.content.length === 1 ? block.content[0] : undefined;
  const child = only?.type === 'mention' && only.mentionType === 'page'
    ? mentionPages.find(page => page.isChild && page.id === only.id) : undefined;
  if (child) {
    return (
      <Link className="quilt-child-link quilt-mention-page" data-mention-id={child.id}
        to={`/${child.id}`} onClick={event => event.stopPropagation()}>
        <span aria-hidden="true">{child.icon ? <PageIconMark icon={child.icon} /> : <FileText size={18} />}</span>
        <span>{child.title || t('common.untitled')}</span>
      </Link>
    );
  }
  return (
    <EditableContent
      content={block.content}
      onChange={onContentChange}
      onKeyDown={onKeyDown}
      onPasteMultiline={onPasteMultiline}
      placeholder={t('placeholder.paragraph')}
      className="quilt-paragraph"
    />
  );
}
