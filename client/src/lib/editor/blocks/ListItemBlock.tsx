import { EditableContent } from '../EditableContent';
import type { Block, InlineContent } from '../types';

interface Props {
  block: Block;
  index: number;
  onContentChange: (content: InlineContent[]) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onToggleCheck?: () => void;
  numberedIndex?: number;
}

export function ListItemBlock({ block, onContentChange, onKeyDown, onToggleCheck, numberedIndex }: Props) {
  const isBullet = block.type === 'bulletListItem';
  const isNumbered = block.type === 'numberedListItem';
  const isCheck = block.type === 'checkListItem';

  return (
    <div className={`quilt-list-item quilt-list-${block.type}`}>
      {isBullet && <span className="quilt-list-marker quilt-bullet-marker">•</span>}
      {isNumbered && <span className="quilt-list-marker quilt-number-marker">{(numberedIndex ?? 1)}.</span>}
      {isCheck && (
        <input
          type="checkbox"
          className="quilt-checkbox"
          checked={!!block.props.checked}
          onChange={onToggleCheck}
        />
      )}
      <EditableContent
        content={block.content}
        onChange={onContentChange}
        onKeyDown={onKeyDown}
        placeholder="목록"
        className="quilt-list-content"
      />
    </div>
  );
}
