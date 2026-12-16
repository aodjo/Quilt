/**
 * ListItemBlock - Unified component for all list item types.
 *
 * Renders bullet, numbered, and checklist items with appropriate
 * markers and styling.
 */
import { listMarker } from '../blockTree';
import { contentToText } from '../inline';
import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';
import { useI18n } from '../../../i18n';

/**
 * Props for ListItemBlock component.
 *
 * @property block - Block data with type determining list style
 * @property index - Position in the blocks array
 * @property onContentChange - Callback when content changes
 * @property onKeyDown - Keyboard event handler
 * @property onPasteMultiline - Handler for multiline paste
 * @property onToggleCheck - Toggle callback for checkListItem
 * @property numberedIndex - Display number for numberedListItem
 */
interface Props {
  block: Block;
  index: number;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
  onToggleCheck?: () => void;
  listDepth?: number;
  numberedIndex?: number;
}

/**
 * Renders a list item with type-appropriate marker.
 *
 * - bulletListItem: Shows bullet marker (•)
 * - numberedListItem: Shows sequential number
 * - checkListItem: Shows interactive checkbox
 *
 * @param props - ListItemBlock props
 * @returns List item with marker and editable content
 */
export function ListItemBlock({
  block,
  onContentChange,
  onKeyDown,
  onPasteMultiline,
  onToggleCheck,
  listDepth = 0,
  numberedIndex,
}: Props) {
  const { t } = useI18n();
  const isBullet = block.type === 'bulletListItem';
  const isNumbered = block.type === 'numberedListItem';
  const isCheck = block.type === 'checkListItem';

  return (
    <div
      className={`quilt-list-item quilt-list-${block.type}${isCheck && block.props.checked ? ' checked' : ''}`}
    >
      {isBullet && <span className="quilt-list-marker quilt-bullet-marker">{listMarker(0, listDepth)}</span>}
      {isNumbered && (
        <span className="quilt-list-marker quilt-number-marker">{listMarker(numberedIndex ?? 1, listDepth)}</span>
      )}
      {isCheck && (
        <button
          className={`quilt-checkbox ${block.props.checked ? 'checked' : ''}`}
          type="button"
          role="checkbox"
          aria-checked={!!block.props.checked}
          aria-label={contentToText(block.content) || t('block.checkListItem')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onToggleCheck}
          contentEditable={false}
        >
          {block.props.checked ? (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path
                d="M2.5 6L5 8.5L9.5 3.5"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : null}
        </button>
      )}
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        onPasteMultiline={onPasteMultiline}
        placeholder={t(isCheck ? 'placeholder.task' : 'placeholder.list')}
        className="quilt-list-content"
      />
    </div>
  );
}
