import { MessageCircle } from 'lucide-react';
import type { DbRow } from '../../lib/api';
import { useI18n } from '../../i18n';
import { rowDiscussionCount, type DatabaseRowDiscussions } from './rowDiscussions';
import './row-discussion-marker.css';

export function RowDiscussionMarker({
  discussions,
  row,
  name,
}: {
  discussions?: DatabaseRowDiscussions;
  row: DbRow;
  name: string;
}) {
  const { t } = useI18n();
  const count = rowDiscussionCount(row, discussions);
  if (!discussions || count <= 0) return null;
  return (
    <button
      type="button"
      className="qdb-row-discussion-marker"
      data-row-discussion-marker={row.id}
      aria-label={t('comments.rowDiscussionOpen', { name, count })}
      aria-haspopup="dialog"
      draggable={false}
      onClick={(event) => {
        event.stopPropagation();
        discussions.onOpen(row);
      }}
    >
      <MessageCircle size={13} aria-hidden="true" />
      <span aria-hidden="true">{count > 99 ? '99+' : count}</span>
    </button>
  );
}
