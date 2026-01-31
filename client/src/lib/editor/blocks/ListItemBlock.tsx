import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  index: number;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
  onToggleCheck?: () => void;
  numberedIndex?: number;
}

export function ListItemBlock({ block, onContentChange, onKeyDown, onPasteMultiline, onToggleCheck, numberedIndex }: Props) {
  const isBullet = block.type === 'bulletListItem';
  const isNumbered = block.type === 'numberedListItem';
  const isCheck = block.type === 'checkListItem';

  return (
    <div className={`quilt-list-item quilt-list-${block.type}${isCheck && block.props.checked ? ' checked' : ''}`}>
      {isBullet && <span className="quilt-list-marker quilt-bullet-marker">•</span>}
      {isNumbered && <span className="quilt-list-marker quilt-number-marker">{(numberedIndex ?? 1)}.</span>}
      {isCheck && (
        <button
          className={`quilt-checkbox ${block.props.checked ? 'checked' : ''}`}
          onClick={onToggleCheck}
          contentEditable={false}
        >
          {block.props.checked ? (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M2.5 6L5 8.5L9.5 3.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          ) : null}
        </button>
      )}
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        onPasteMultiline={onPasteMultiline}
        placeholder="목록"
        className="quilt-list-content"
      />
    </div>
  );
}
