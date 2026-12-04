import { useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MessageCircle } from 'lucide-react';
import { commentNotificationIds, usePageComments } from '../../hooks/usePageComments';
import { useI18n } from '../../i18n';
import type { Comment, CommentTextAnchor, DbData, User } from '../../lib/api';
import { Comments } from '../Comments';
import { RowCommentContext } from './rowCommentContext';
import './row-comments.css';

type Theme = 'light' | 'dark';
type PropertyTarget = { id: string; name: string; allowNewThread: boolean };

function RowCommentSheet({ pageId, blockId, textAnchor, threadId, property, pageName, canComment, publicLink, currentUser, theme, comments, onClose }: {
  pageId: string;
  blockId?: string;
  textAnchor?: CommentTextAnchor;
  threadId?: string;
  property?: PropertyTarget;
  pageName?: string;
  canComment: boolean;
  publicLink: boolean;
  currentUser?: User;
  theme?: Theme;
  comments?: Comment[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    if (!dialog) return;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [dialog]);

  return createPortal(
    <dialog
      ref={setDialog}
      className="qdb-row-comment-sheet"
      data-row-comment-sheet=""
      data-property-comment-sheet={property?.id}
      data-row-discussion-sheet={pageName ? '' : undefined}
      data-theme={theme}
      aria-label={property ? t('comments.propertyTitle', { name: property.name })
        : pageName ? t('comments.rowDiscussionTitle', { name: pageName })
          : t(blockId ? 'comments.blockTitle' : 'comments.pageDiscussion')}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <Comments
        pageId={pageId}
        open
        scope={{ blockId, textAnchor, threadId, pageName, propertyId: property?.id, propertyName: property?.name, allowNewThread: property?.allowNewThread }}
        items={comments}
        readOnly={!canComment}
        publicLink={publicLink}
        currentUser={currentUser}
        portalContainer={dialog ?? undefined}
        onClose={onClose}
      />
    </dialog>,
    document.body,
  );
}

export function RowDiscussionDialog({ pageId, pageName, canComment, publicLink = false, currentUser, theme, onClose }: {
  pageId: string;
  pageName: string;
  canComment: boolean;
  publicLink?: boolean;
  currentUser?: User;
  theme?: Theme;
  onClose: () => void;
}) {
  return (
    <RowCommentSheet
      pageId={pageId}
      pageName={pageName}
      canComment={canComment}
      publicLink={publicLink}
      currentUser={currentUser}
      theme={theme}
      onClose={onClose}
    />
  );
}

export function PropertyCommentDialog({ pageId, propertyId, propertyName, canComment, allowNewThread = true, publicLink = false, currentUser, theme, onClose }: {
  pageId: string;
  propertyId: string;
  propertyName: string;
  canComment: boolean;
  allowNewThread?: boolean;
  publicLink?: boolean;
  currentUser?: User;
  theme?: Theme;
  onClose: () => void;
}) {
  return (
    <RowCommentSheet
      pageId={pageId}
      property={{ id: propertyId, name: propertyName, allowNewThread }}
      canComment={canComment}
      publicLink={publicLink}
      currentUser={currentUser}
      theme={theme}
      onClose={onClose}
    />
  );
}

export function RowCommentScope({ pageId, canComment = false, publicLink = false, currentUser, options, theme, items, children }: {
  pageId?: string;
  canComment?: boolean;
  publicLink?: boolean;
  currentUser?: User;
  options?: DbData['rowPageOptions'];
  theme?: Theme;
  items?: Comment[];
  children: ReactNode;
}) {
  const { comments: fetched } = usePageComments(items ? undefined : pageId, publicLink);
  const comments = items ?? fetched;
  const [target, setTarget] = useState<{ pageId: string; blockId?: string; textAnchor?: CommentTextAnchor; threadId?: string; property?: PropertyTarget }>();
  const { roots, textRoots, propertyRoots } = useMemo(() => {
    const result = new Map<string | undefined, Comment[]>();
    const properties = new Map<string, Comment[]>();
    const anchors: Comment[] = [];
    for (const comment of comments) {
      if (comment.parentId || comment.resolved) continue;
      if (comment.propertyId) {
        const group = properties.get(comment.propertyId);
        if (group) group.push(comment);
        else properties.set(comment.propertyId, [comment]);
        continue;
      }
      if (comment.textAnchor) anchors.push(comment);
      const ids = new Set(comment.textAnchor?.ranges.map(({ blockId }) => blockId) ?? [comment.blockId]);
      for (const blockId of ids) {
        const group = result.get(blockId);
        if (group) group.push(comment);
        else result.set(blockId, [comment]);
      }
    }
    return { roots: result, textRoots: anchors, propertyRoots: properties };
  }, [comments]);
  const unreadThreads = useMemo(() => commentNotificationIds(comments), [comments]);
  const active = target?.pageId === pageId ? target : undefined;
  const draftTextAnchor = active?.textAnchor;
  const pageDiscussions = options?.pageDiscussions !== false;
  const minimal = options?.inlineComments === 'minimal';
  const context = useMemo(() => pageId ? {
    pageId,
    canComment,
    pageDiscussions,
    minimal,
    roots,
    propertyRoots,
    textRoots,
    unreadThreads,
    draftTextAnchor,
    open: (blockId?: string, textAnchor?: CommentTextAnchor, threadId?: string) =>
      setTarget({ pageId, blockId, textAnchor, threadId }),
    openProperty: (id: string, name: string, allowNewThread: boolean) =>
      setTarget({ pageId, property: { id, name, allowNewThread } }),
  } : null, [pageId, canComment, pageDiscussions, minimal, roots, textRoots, propertyRoots, unreadThreads, draftTextAnchor]);

  return (
    <RowCommentContext.Provider value={context}>
      {children}
      {active && (
        <RowCommentSheet
          key={JSON.stringify(active)}
          pageId={active.pageId}
          blockId={active.blockId}
          textAnchor={active.textAnchor}
          threadId={active.threadId}
          property={active.property}
          canComment={canComment}
          publicLink={publicLink}
          currentUser={currentUser}
          theme={theme}
          comments={comments}
          onClose={() => setTarget(undefined)}
        />
      )}
    </RowCommentContext.Provider>
  );
}

export function RowPageDiscussion() {
  const context = useContext(RowCommentContext);
  const { t } = useI18n();
  if (!context?.pageDiscussions) return null;
  const roots = context.roots.get(undefined);
  const latest = roots?.at(-1);
  if (!latest && !context.canComment) return null;
  const unread = roots?.some(({ id }) => context.unreadThreads.has(id));

  return (
    <section className="qdb-row-discussion" data-row-page-discussion="" aria-label={t('comments.pageDiscussion')}>
      <button
        type="button"
        data-row-discussion-open=""
        aria-haspopup="dialog"
        aria-description={unread ? t('comments.unreadAvailable') : undefined}
        onClick={() => context.open()}
      >
        <MessageCircle size={16} aria-hidden="true" />
        <span>{t('comments.pageDiscussion')}</span>
        {latest && <span className="qdb-row-discussion-count">{roots?.length}</span>}
        {unread && <span className="comment-unread-dot" aria-hidden="true" />}
      </button>
      {latest && (
        <p>
          <strong>{latest.authorName}</strong> {latest.text}
        </p>
      )}
    </section>
  );
}
