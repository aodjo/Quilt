import { useContext } from 'react';
import { MessageCircle, MessageSquarePlus } from 'lucide-react';
import { useI18n } from '../../i18n';
import { RowCommentContext } from './rowCommentContext';

export function RowBlockComments({ blockId }: { blockId: string }) {
  const context = useContext(RowCommentContext);
  const { t } = useI18n();
  if (!context) return null;
  const roots = context.roots.get(blockId);
  const latest = roots?.at(-1);
  if (!latest && !context.canComment) return null;
  const count = roots?.length ?? 0;
  const unread = roots?.some(({ id }) => context.unreadThreads.has(id));

  return (
    <div
      className="qdb-row-block-comments"
      data-row-block-comments={blockId}
      data-empty={!latest || undefined}
      data-minimal={context.minimal || undefined}
      contentEditable={false}
    >
      <button
        type="button"
        data-row-block-comment=""
        aria-haspopup="dialog"
        aria-label={count ? t('comments.blockOpen', { count }) : t('comments.blockAdd')}
        aria-description={unread ? t('comments.unreadAvailable') : undefined}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          context.open(blockId);
        }}
      >
        {latest ? <MessageCircle size={14} aria-hidden="true" /> : <MessageSquarePlus size={14} aria-hidden="true" />}
        {latest && <span aria-hidden="true">{count}</span>}
        {unread && <span className="comment-unread-dot" aria-hidden="true" />}
        {latest && !context.minimal && (
          <span data-row-block-comment-preview="">
            <strong>{latest.authorName}</strong>
            <span>{latest.text}</span>
          </span>
        )}
      </button>
    </div>
  );
}
