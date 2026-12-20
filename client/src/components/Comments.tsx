import { createContext, Fragment, useContext, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Bell, BellOff, Link as LinkIcon, Pencil } from 'lucide-react';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import type { Comment, CommentNotificationMode, CommentTextAnchor, Reaction, User } from '../lib/api';
import { EmojiPicker } from './EmojiPicker';
import { useI18n } from '../i18n';
import { pageCommentsChanged, usePageComments } from '../hooks/usePageComments';

const CommentPortalContext = createContext<HTMLElement | null>(null);
const textExcerpt = (anchor: CommentTextAnchor) => {
  const text = anchor.ranges.map(({ quote }) => quote.replaceAll('\uFFFC', '…')).join(' … ');
  return text.length > 280 ? `${text.slice(0, 280)}…` : text;
};

// ── Helpers ──

function timeAgo(
  ts: number,
  locale: 'ko' | 'en',
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return t('comments.justNow');
  if (m < 60) return t('comments.minutesAgo', { count: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t('comments.hoursAgo', { count: h });
  const d = Math.floor(h / 24);
  if (d < 7) return t('comments.daysAgo', { count: d });
  return new Date(ts).toLocaleDateString(locale === 'ko' ? 'ko-KR' : 'en-US');
}

interface Thread {
  root: Comment;
  replies: Comment[];
}

const discussionStatuses = ['open', 'read', 'unread', 'resolved', 'all', 'readAndResolved', 'unreadAndResolved'] as const;
type DiscussionStatus = (typeof discussionStatuses)[number];

function matchesDiscussionStatus({ root, replies }: Thread, status: DiscussionStatus) {
  if (root.resolved) return status === 'resolved' || status === 'all' || status === 'readAndResolved' || status === 'unreadAndResolved';
  if (status === 'resolved') return false;
  const unread = !!root.unread || replies.some((reply) => reply.unread);
  if (status === 'read' || status === 'readAndResolved') return !unread;
  if (status === 'unread' || status === 'unreadAndResolved') return unread;
  return true;
}

function groupThreads(comments: Comment[]): Thread[] {
  const roots = comments.filter((c) => !c.parentId);
  const replyMap = new Map<string, Comment[]>();
  for (const c of comments) {
    if (c.parentId) {
      const arr = replyMap.get(c.parentId) || [];
      arr.push(c);
      replyMap.set(c.parentId, arr);
    }
  }
  return roots.map((root) => ({
    root,
    replies: replyMap.get(root.id) || [],
  }));
}

function groupReactions(reactions: Reaction[], userId?: string) {
  const map = new Map<string, { emoji: string; count: number; users: string[]; hasOwn: boolean }>();
  for (const r of reactions) {
    const existing = map.get(r.emoji);
    if (existing) {
      existing.count++;
      existing.users.push(r.userName);
      if (r.userId === userId) existing.hasOwn = true;
    } else {
      map.set(r.emoji, {
        emoji: r.emoji,
        count: 1,
        users: [r.userName],
        hasOwn: r.userId === userId,
      });
    }
  }
  return Array.from(map.values());
}

// ── Portal Tooltip ──

function Tooltip({
  text,
  anchorRef,
}: {
  text: string;
  anchorRef: React.RefObject<HTMLElement | null>;
}) {
  const tipRef = useRef<HTMLDivElement>(null);
  const portalContainer = useContext(CommentPortalContext);

  useLayoutEffect(() => {
    const el = anchorRef.current;
    const tip = tipRef.current;
    if (!el || !tip) return;
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const gap = 6;
    let top = r.top - gap - th;
    let left = r.left + r.width / 2 - tw / 2;
    if (top < 4) top = r.bottom + gap;
    if (left < 4) left = 4;
    if (left + tw > window.innerWidth - 4) left = window.innerWidth - 4 - tw;
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
    tip.style.opacity = '1';
  }, [anchorRef, portalContainer, text]);

  return createPortal(
    <div ref={tipRef} className="c-tooltip" style={{ opacity: 0 }}>
      {text}
    </div>,
    portalContainer ?? document.body,
  );
}

function ActionBtn({
  tooltip,
  onClick,
  resolveAction,
  children,
}: {
  tooltip: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  resolveAction?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [hover, setHover] = useState(false);
  return (
    <>
      <button
        ref={ref}
        className="thread-msg-action"
        type="button"
        aria-label={tooltip}
        data-comment-resolve={resolveAction ? '' : undefined}
        onClick={onClick}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
      >
        {children}
      </button>
      {hover && <Tooltip text={tooltip} anchorRef={ref} />}
    </>
  );
}

// ── Icons ──

const EmojiIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" />
    <circle cx="5.8" cy="6.8" r="0.9" fill="currentColor" />
    <circle cx="10.2" cy="6.8" r="0.9" fill="currentColor" />
    <path
      d="M5.5 9.8c.7 1.1 1.5 1.5 2.5 1.5s1.8-.4 2.5-1.5"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
    />
  </svg>
);
const CheckIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path
      d="M3.5 8.5l3 3 6-7"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
const DotsIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <circle cx="3.5" cy="8" r="1.25" fill="currentColor" />
    <circle cx="8" cy="8" r="1.25" fill="currentColor" />
    <circle cx="12.5" cy="8" r="1.25" fill="currentColor" />
  </svg>
);
const TrashIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
    <path
      d="M2.5 4h9M5.5 2.5h3a.75.75 0 01.75.75V4h-4.5V3.25a.75.75 0 01.75-.75z"
      stroke="currentColor"
      strokeWidth="1.1"
    />
    <path
      d="M3.5 4l.4 7a1 1 0 001 .95h4.2a1 1 0 001-.95l.4-7"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
    />
    <path
      d="M5.75 6.5v3M8.25 6.5v3"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
    />
  </svg>
);
const ReplyIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path
      d="M6.5 4L3 7.5 6.5 11"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M3 7.5h6.5a3 3 0 013 3V12"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
const SendIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path d="M2 13V3l12 5-12 5z" fill="currentColor" />
  </svg>
);

// ── Single Comment Row ──

function CommentRow({
  c,
  isReply,
  onResolve,
  onReply,
  onDelete,
  onEdit,
  onCopyLink,
  muted,
  savingMute,
  onToggleMute,
  onEmojiOpen,
  onReactPill,
  menuOpenId,
  setMenuOpenId,
  menuRef,
  userId,
  knownAuthors,
  locale,
  t,
  readOnly = false,
  linkTarget = false,
}: {
  c: Comment;
  isReply?: boolean;
  onResolve?: () => void;
  onReply?: () => void;
  onDelete: () => void;
  onEdit: (text: string, expectedText: string) => Promise<boolean>;
  onCopyLink: () => void;
  muted?: boolean;
  savingMute: boolean;
  onToggleMute: (muted: boolean) => void;
  onEmojiOpen: (commentId: string, rect: DOMRect) => void;
  onReactPill: (commentId: string, emoji: string) => void;
  menuOpenId: string | null;
  setMenuOpenId: (id: string | null) => void;
  menuRef: React.RefObject<HTMLDivElement | null>;
  userId?: string;
  readOnly?: boolean;
  linkTarget?: boolean;
  knownAuthors?: Set<string>;
  locale: 'ko' | 'en';
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const canEdit = !readOnly && !!userId && c.authorId === userId;
  const [draft, setDraft] = useState<{ text: string; expectedText: string }>();
  const [savingEdit, setSavingEdit] = useState(false);
  const messageRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const restoreEditFocus = useRef(false);
  const editing = canEdit && draft !== undefined;
  const editConflict = editing && draft.expectedText !== c.text;
  useLayoutEffect(() => {
    if (editing) editRef.current?.focus({ preventScroll: true });
    else if (restoreEditFocus.current) {
      restoreEditFocus.current = false;
      messageRef.current?.querySelector<HTMLButtonElement>('.thread-msg-action-wrap > button')?.focus({ preventScroll: true });
    }
  }, [editing]);

  const closeEdit = () => {
    restoreEditFocus.current = true;
    setDraft(undefined);
  };
  const saveEdit = async () => {
    if (!editing || editConflict || savingEdit || !draft.text.trim()) return;
    if (draft.text === draft.expectedText) {
      closeEdit();
      return;
    }
    setSavingEdit(true);
    try {
      if (await onEdit(draft.text, draft.expectedText)) closeEdit();
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div
      ref={messageRef}
      className={`thread-msg ${isReply ? 'thread-msg-reply' : ''} ${c.resolved ? 'thread-msg-resolved' : ''}`}
      data-comment-message={c.id}
      data-comment-link-target={linkTarget || undefined}
      tabIndex={linkTarget ? -1 : undefined}
    >
      <div className="thread-msg-avatar">
        {c.authorName ? c.authorName.charAt(0).toUpperCase() : '?'}
      </div>
      <div className="thread-msg-content">
        <div className="thread-msg-meta">
          <span className="thread-msg-author">{c.authorName || t('comments.anonymous')}</span>
          <span className="thread-msg-time">{timeAgo(c.createdAt, locale, t)}</span>
          {c.editedAt !== undefined && (
            <span className="thread-msg-time" data-comment-edited="" title={new Date(c.editedAt).toLocaleString(locale)}>{t('comments.edited')}</span>
          )}
          {c.resolved && <span className="thread-resolved-badge">{t('comments.resolved')}</span>}
        </div>
        {editing ? (
          <div className="thread-message-edit">
            <textarea
              ref={editRef}
              data-comment-edit-input=""
              aria-label={t('comments.edit')}
              value={draft.text}
              disabled={savingEdit}
              rows={3}
              onChange={(event) => setDraft({ ...draft, text: event.currentTarget.value })}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!savingEdit) closeEdit();
                } else if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void saveEdit();
                }
              }}
            />
            {editConflict && (
              <div className="thread-edit-conflict" role="status">
                <span>{t('comments.editConflict')}</span>
                <blockquote>{c.text}</blockquote>
                <button type="button" onClick={() => setDraft({ ...draft, expectedText: c.text })}>{t('comments.acceptLatest')}</button>
              </div>
            )}
            <div className="thread-message-edit-actions">
              <button type="button" onClick={closeEdit} disabled={savingEdit}>{t('common.cancel')}</button>
              <button type="button" data-comment-edit-save="" onClick={() => void saveEdit()} disabled={editConflict || savingEdit || !draft.text.trim()}>{t('comments.saveEdit')}</button>
            </div>
          </div>
        ) : <div className="thread-msg-text">
          {c.text.startsWith('@')
            ? (() => {
                const spaceIdx = c.text.indexOf(' ');
                if (spaceIdx === -1) return c.text;
                const mention = c.text.slice(1, spaceIdx);
                if (!knownAuthors || !knownAuthors.has(mention)) return c.text;
                const rest = c.text.slice(spaceIdx);
                return (
                  <>
                    <span className="thread-mention">@{mention}</span>
                    {rest}
                  </>
                );
              })()
            : c.text}
        </div>}
        {c.reactions && c.reactions.length > 0 && (
          <div className="thread-reactions">
            {groupReactions(c.reactions, userId).map((r) => (
              <button
                key={r.emoji}
                className={`thread-reaction ${r.hasOwn ? 'active' : ''}`}
                disabled={readOnly}
                onClick={() => onReactPill(c.id, r.emoji)}
                title={r.users.join(', ')}
              >
                {r.emoji} {r.count}
              </button>
            ))}
            {!readOnly && (
              <button
                className="thread-reaction thread-reaction-add"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  onEmojiOpen(c.id, rect);
                }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" />
                  <path
                    d="M8 5v6M5 8h6"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            )}
          </div>
        )}
      </div>
      {!editing && (
        <div className="thread-msg-actions">
          {!readOnly && (
            <>
              <ActionBtn
                tooltip={t('comments.tooltip.addEmoji')}
                onClick={(event) => onEmojiOpen(c.id, event.currentTarget.getBoundingClientRect())}
              >
                <EmojiIcon />
              </ActionBtn>
              {onReply && (
                <ActionBtn tooltip={t('comments.tooltip.reply')} onClick={onReply}>
                  <ReplyIcon />
                </ActionBtn>
              )}
              {onResolve && (
                <ActionBtn
                  tooltip={c.resolved ? t('comments.tooltip.unresolve') : t('comments.tooltip.resolve')}
                  onClick={onResolve}
                  resolveAction
                >
                  <CheckIcon />
                </ActionBtn>
              )}
            </>
          )}
          <div className="thread-msg-action-wrap" ref={menuOpenId === c.id ? menuRef : undefined}>
            <ActionBtn
              tooltip={t('comments.tooltip.more')}
              onClick={() => setMenuOpenId(menuOpenId === c.id ? null : c.id)}
            >
              <DotsIcon />
            </ActionBtn>
            {menuOpenId === c.id && (
              <div className="thread-msg-dropdown">
                <button type="button" className="thread-msg-dropdown-item" data-comment-permalink="" onClick={onCopyLink}>
                  <LinkIcon size={14} aria-hidden="true" /> {t('comments.copyLink')}
                </button>
                {muted !== undefined && (
                  <button
                    type="button"
                    className="thread-msg-dropdown-item"
                    data-comment-mute={muted ? undefined : ''}
                    data-comment-unmute={muted ? '' : undefined}
                    disabled={savingMute}
                    onClick={() => {
                      setMenuOpenId(null);
                      messageRef.current?.querySelector<HTMLButtonElement>('.thread-msg-action-wrap > button')?.focus({ preventScroll: true });
                      onToggleMute(!muted);
                    }}
                  >
                    {muted ? <Bell size={14} aria-hidden="true" /> : <BellOff size={14} aria-hidden="true" />}
                    {t(muted ? 'comments.unmuteReplies' : 'comments.muteReplies')}
                  </button>
                )}
                {canEdit && (
                  <>
                    <button type="button" className="thread-msg-dropdown-item" data-comment-edit="" onClick={() => {
                      setMenuOpenId(null);
                      setDraft({ text: c.text, expectedText: c.text });
                    }}>
                      <Pencil size={14} aria-hidden="true" /> {t('comments.edit')}
                    </button>
                    <button type="button" className="thread-msg-dropdown-item danger" onClick={onDelete}>
                      <TrashIcon /> {t('comments.delete')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Thread Group ──

function ThreadGroup({
  thread,
  pageId,
  onUpdate,
  menuOpenId,
  setMenuOpenId,
  menuRef,
  userId,
  onEmojiOpen,
  onReactPill,
  locale,
  t,
  readOnly = false,
  publicLink,
  onError,
  onLocate,
  onRead,
  onUnread,
  onCopyLink,
  targetCommentId,
}: {
  readOnly?: boolean;
  thread: Thread;
  pageId: string;
  onUpdate: () => void;
  menuOpenId: string | null;
  setMenuOpenId: (id: string | null) => void;
  menuRef: React.RefObject<HTMLDivElement | null>;
  userId?: string;
  onEmojiOpen: (commentId: string, rect: DOMRect) => void;
  onReactPill: (commentId: string, emoji: string) => void;
  locale: 'ko' | 'en';
  t: (key: string, params?: Record<string, string | number>) => string;
  publicLink: boolean;
  onError: (error: unknown) => void;
  onLocate?: (root: Comment) => void;
  onRead: (thread: Thread) => void;
  onUnread: (root: Comment) => void;
  onCopyLink: (id: string) => void;
  targetCommentId?: string;
}) {
  const [expanded, setExpanded] = useState(!!targetCommentId);
  const [firstUnreadReply, setFirstUnreadReply] = useState<string>();
  const [showReplyInput, setShowReplyInput] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [savingMute, setSavingMute] = useState(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);

  const resolve = async () => {
    try {
      await api.resolveComment(pageId, thread.root.id, { publicLink });
      onUpdate();
    } catch (error) {
      onError(error);
    }
  };

  const remove = async (id: string) => {
    setMenuOpenId(null);
    try {
      await api.deleteComment(pageId, id, { publicLink });
      onUpdate();
    } catch (error) {
      onError(error);
    }
  };

  const edit = async (id: string, text: string, expectedText: string) => {
    try {
      await api.editComment(pageId, id, text, expectedText, { publicLink });
      onUpdate();
      return true;
    } catch (error) {
      if (error instanceof api.ApiError && error.status === 409) pageCommentsChanged(pageId);
      onError(error);
      return false;
    }
  };

  const changeMute = async (muted: boolean) => {
    setSavingMute(true);
    try {
      await api.setCommentThreadMute(pageId, thread.root.id, muted, { publicLink });
      onUpdate();
    } catch (error) {
      pageCommentsChanged(pageId);
      onError(error);
    } finally {
      setSavingMute(false);
    }
  };

  const expandReplies = () => {
    if (!expanded) setFirstUnreadReply(thread.replies.find((reply) => reply.unread)?.id);
    setExpanded(true);
    onRead(thread);
  };

  const openReply = (mentionName?: string) => {
    setShowReplyInput(true);
    expandReplies();
    if (mentionName) {
      setReplyText(`@${mentionName} `);
    }
    setTimeout(() => replyRef.current?.focus(), 50);
  };

  const submitReply = async () => {
    if (!replyText.trim()) return;
    try {
      await api.addComment(pageId, replyText.trim(), thread.root.id, undefined, { publicLink });
      setReplyText('');
      setShowReplyInput(false);
      onUpdate();
    } catch (error) {
      onError(error);
    }
  };

  const cancelReply = () => {
    setReplyText('');
    setShowReplyInput(false);
  };

  const hasReplies = thread.replies.length > 0;
  const unread = !thread.root.resolved && (!!thread.root.unread || thread.replies.some((reply) => reply.unread));
  const newReply = !thread.root.resolved && (firstUnreadReply ?? thread.replies.find((reply) => reply.unread)?.id);

  const knownAuthors = new Set<string>();
  if (thread.root.authorName) knownAuthors.add(thread.root.authorName);
  for (const r of thread.replies) {
    if (r.authorName) knownAuthors.add(r.authorName);
  }

  return (
    <div
      className={`thread-group ${thread.root.resolved ? 'thread-group-resolved' : ''}`}
      data-comment-thread={thread.root.id}
      data-comment-unread={unread ? 'true' : undefined}
    >
      {onLocate ? (
        <button
          type="button"
          className="thread-location"
          data-comment-location={thread.root.id}
          onClick={() => {
            if (hasReplies) expandReplies();
            else onRead(thread);
            onLocate(thread.root);
          }}
        >
          <ArrowUpRight size={14} aria-hidden="true" />
          <span>
            {thread.root.textAnchor ? textExcerpt(thread.root.textAnchor) : t(thread.root.propertyId
              ? 'comments.jumpToProperty' : thread.root.blockId ? 'comments.jumpToBlock' : 'comments.jumpToPage')}
          </span>
        </button>
      ) : thread.root.textAnchor && (
        <blockquote className="thread-comment-quote">{textExcerpt(thread.root.textAnchor)}</blockquote>
      )}
      {!thread.root.resolved && thread.root.unread !== undefined && (
        <button
          className="thread-mark-read"
          type="button"
          data-comment-mark-read={unread ? '' : undefined}
          data-comment-mark-unread={unread ? undefined : ''}
          onClick={() => unread ? onRead(thread) : onUnread(thread.root)}
        >
          {unread && <span className="comment-unread-dot" aria-hidden="true" />}
          {t(unread ? 'comments.markRead' : 'comments.markUnread')}
        </button>
      )}
      <CommentRow
        readOnly={readOnly}
        c={thread.root}
        linkTarget={targetCommentId === thread.root.id}
        onResolve={resolve}
        onReply={() => openReply()}
        onDelete={() => remove(thread.root.id)}
        onEdit={(text, expectedText) => edit(thread.root.id, text, expectedText)}
        onCopyLink={() => onCopyLink(thread.root.id)}
        muted={thread.root.muted}
        savingMute={savingMute}
        onToggleMute={changeMute}
        onEmojiOpen={onEmojiOpen}
        onReactPill={onReactPill}
        menuOpenId={menuOpenId}
        setMenuOpenId={setMenuOpenId}
        menuRef={menuRef}
        userId={userId}
        knownAuthors={knownAuthors}
        locale={locale}
        t={t}
      />

      {/* Reply toggle */}
      {hasReplies && !expanded && (
        <button className="thread-reply-toggle" onClick={expandReplies}>
          {t('comments.repliesCount', { count: thread.replies.length })}
        </button>
      )}

      {/* Replies */}
      {expanded && (
        <div className="thread-replies">
          {thread.replies.map((r) => (
            <Fragment key={r.id}>
              {newReply === r.id && <div className="thread-new-replies" data-comment-new-replies="">{t('comments.newReplies')}</div>}
              <CommentRow
                readOnly={readOnly}
                c={r}
                isReply
                linkTarget={targetCommentId === r.id}
                onReply={() => openReply(r.authorName)}
                onDelete={() => remove(r.id)}
                onEdit={(text, expectedText) => edit(r.id, text, expectedText)}
                onCopyLink={() => onCopyLink(r.id)}
                muted={thread.root.muted}
                savingMute={savingMute}
                onToggleMute={changeMute}
                onEmojiOpen={onEmojiOpen}
                onReactPill={onReactPill}
                menuOpenId={menuOpenId}
                setMenuOpenId={setMenuOpenId}
                menuRef={menuRef}
                userId={userId}
                knownAuthors={knownAuthors}
                locale={locale}
                t={t}
              />
            </Fragment>
          ))}
        </div>
      )}

      {/* Reply input — only when triggered */}
      {!readOnly && showReplyInput && (
        <div className="thread-reply-input">
          <textarea
            ref={replyRef}
            className="thread-reply-field"
            placeholder={t('comments.replyPlaceholder')}
            spellCheck={false}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submitReply();
              }
              if (e.key === 'Escape') cancelReply();
            }}
            rows={1}
          />
          <button className="thread-reply-send" onClick={submitReply} disabled={!replyText.trim()}>
            <SendIcon />
          </button>
        </div>
      )}

      {/* Collapse */}
      {expanded && hasReplies && (
        <button
          className="thread-reply-toggle"
          onClick={() => {
            setExpanded(false);
            setShowReplyInput(false);
          }}
        >
          {t('comments.collapseReplies')}
        </button>
      )}
    </div>
  );
}

// ── Main Component ──

interface Props {
  pageId: string;
  open: boolean;
  onClose: () => void;
  readOnly?: boolean;
  currentUser?: User;
  publicLink?: boolean;
  scope?: {
    blockId?: string;
    textAnchor?: CommentTextAnchor;
    threadId?: string;
    propertyId?: string;
    propertyName?: string;
    pageName?: string;
    allowNewThread?: boolean;
  };
  items?: Comment[];
  portalContainer?: HTMLElement;
  onLocate?: (root: Comment, fromPermalink?: boolean) => void;
  targetCommentId?: string;
  inline?: boolean;
  autoFocus?: boolean;
}

export function Comments({ pageId, open, onClose, readOnly = false, currentUser, publicLink = false, scope, items, portalContainer, onLocate, targetCommentId, inline = false, autoFocus = !inline }: Props) {
  const { locale, t } = useI18n();
  const { user: contextUser } = useAppContext();
  const user = currentUser ?? contextUser;
  const { comments: fetched, notificationMode, loaded } = usePageComments(open && !items ? pageId : undefined, publicLink);
  const comments = items ?? fetched;
  const showFilters = !scope;
  const canStartThread = !readOnly && !scope?.threadId && scope?.allowNewThread !== false;
  const [status, setStatus] = useState<DiscussionStatus>('open');
  const [authorIds, setAuthorIds] = useState<string[]>([]);
  const [orderedThreads, setOrderedThreads] = useState<{ pageId: string; ids: string[] }>();
  const [text, setText] = useState('');
  const [commentError, setCommentError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [savingNotificationMode, setSavingNotificationMode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [clipboardFallback, setClipboardFallback] = useState<string>();
  const copiedTimer = useRef(0);
  const [preparedLink, setPreparedLink] = useState<string>();
  const focusedLink = useRef<string | undefined>(undefined);
  const locatedLink = useRef<string | undefined>(undefined);
  const sending = useRef(false);
  const reading = useRef(new Set<string>());
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [emojiPickerFor, setEmojiPickerFor] = useState<string | null>(null);
  const [emojiPickerPos, setEmojiPickerPos] = useState<{ top: number; left: number } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const emojiPickerRef = useRef<HTMLDivElement>(null);

  const load = () => {
    setCommentError('');
    pageCommentsChanged(pageId);
  };
  const reportError = (error: unknown) =>
    setCommentError(error instanceof Error ? error.message : t('comments.actionFailed'));

  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const copyCommentLink = async (id: string) => {
    setMenuOpenId(null);
    setClipboardFallback(undefined);
    setCopiedLink(false);
    window.clearTimeout(copiedTimer.current);
    const url = new URL(`${publicLink ? '/l' : ''}/${encodeURIComponent(pageId)}`, window.location.origin);
    url.searchParams.set('comment', id);
    try {
      await navigator.clipboard.writeText(url.href);
      setCopiedLink(true);
      copiedTimer.current = window.setTimeout(() => setCopiedLink(false), 2600);
    } catch {
      setClipboardFallback(url.href);
    }
  };

  const markThreadRead = async ({ root, replies }: Thread) => {
    const pending = reading.current;
    const ids = [root, ...replies].filter(({ id, unread }) => unread && !pending.has(id)).map(({ id }) => id);
    if (!ids.length) return;
    for (const id of ids) pending.add(id);
    try {
      for (let index = 0; index < ids.length; index += 256)
        await api.markCommentsRead(pageId, root.id, ids.slice(index, index + 256), { publicLink });
      load();
    } catch (error) {
      pageCommentsChanged(pageId);
      reportError(error);
    } finally {
      for (const id of ids) pending.delete(id);
    }
  };

  const markThreadUnread = async (root: Comment) => {
    try {
      await api.markCommentsUnread(pageId, root.id, { publicLink });
      load();
    } catch (error) {
      reportError(error);
    }
  };

  const changeNotificationMode = async (mode: CommentNotificationMode) => {
    setSavingNotificationMode(true);
    try {
      await api.setCommentNotificationMode(pageId, mode, { publicLink });
      load();
    } catch (error) {
      reportError(error);
    } finally {
      setSavingNotificationMode(false);
    }
  };

  useEffect(() => {
    if (open && !showFilters && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [comments, open, showFilters]);

  useLayoutEffect(() => {
    if (open && showFilters && listRef.current) listRef.current.scrollTop = 0;
  }, [open, pageId, showFilters, status, authorIds]);

  useEffect(() => {
    if (!open || !autoFocus || targetCommentId) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 200);
    return () => window.clearTimeout(timer);
  }, [open, autoFocus, targetCommentId]);

  const submit = async () => {
    if (sending.current || !canStartThread || !text.trim()) return;
    sending.current = true;
    setSubmitting(true);
    setCommentError('');
    try {
      await api.addComment(pageId, text.trim(), undefined, scope?.blockId, { publicLink }, scope?.textAnchor, scope?.propertyId);
      setText('');
      if (showFilters) {
        if (status === 'resolved' || status === 'unread' || status === 'unreadAndResolved') setStatus('open');
        if (authorIds.length && (!user || !authorIds.includes(user.id))) setAuthorIds([]);
      }
      load();
    } catch (error) {
      reportError(error);
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  const handleEmojiOpen = (commentId: string, rect: DOMRect) => {
    let top = rect.bottom + 4;
    let left = Math.min(rect.left, window.innerWidth - 330);
    if (top + 400 > window.innerHeight) {
      top = rect.top - 404;
    }
    if (left < 4) left = 4;
    setEmojiPickerFor(commentId);
    setEmojiPickerPos({ top, left });
  };

  const handleReact = async (commentId: string, emoji: string) => {
    try {
      await api.reactComment(pageId, commentId, emoji, { publicLink });
      load();
    } catch (error) {
      reportError(error);
    }
  };

  const handleEmojiSelect = (emoji: string) => {
    if (emojiPickerFor) {
      handleReact(emojiPickerFor, emoji);
    }
    setEmojiPickerFor(null);
    setEmojiPickerPos(null);
  };

  // Close dropdown on outside click
  useEffect(() => {
    if (!menuOpenId) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpenId(null);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menuOpenId]);

  // Close emoji picker on outside click
  useEffect(() => {
    if (!emojiPickerFor) return;
    const handler = (e: MouseEvent) => {
      if (emojiPickerRef.current && !emojiPickerRef.current.contains(e.target as Node)) {
        setEmojiPickerFor(null);
        setEmojiPickerPos(null);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [emojiPickerFor]);

  const scopedThreads = groupThreads(comments).filter(({ root }) => {
    if (inline && (root.resolved || root.blockId || root.propertyId || root.textAnchor)) return false;
    if (!scope) return true;
    if (scope.threadId) return root.id === scope.threadId;
    if (scope.propertyId) return root.propertyId === scope.propertyId;
    if (root.propertyId) return false;
    return root.blockId === scope.blockId ||
      (scope.blockId !== undefined && root.textAnchor?.ranges.some(({ blockId }) => blockId === scope.blockId));
  });
  const linkKey = open && showFilters && targetCommentId ? `${pageId}:${targetCommentId}` : undefined;
  const linkedThread = linkKey ? scopedThreads.find(({ root, replies }) =>
    root.id === targetCommentId || replies.some(({ id }) => id === targetCommentId)) : undefined;
  if (!linkKey && preparedLink) setPreparedLink(undefined);
  else if (linkKey && linkedThread && preparedLink !== linkKey) {
    setPreparedLink(linkKey);
    setStatus(linkedThread.root.resolved ? 'resolved' : 'open');
    setAuthorIds([]);
  }

  useLayoutEffect(() => {
    if (!linkKey) {
      focusedLink.current = undefined;
      locatedLink.current = undefined;
      return;
    }
    if (preparedLink !== linkKey || !targetCommentId || !linkedThread) return;
    if (focusedLink.current !== linkKey) {
      const message = listRef.current?.querySelector<HTMLElement>(`[data-comment-message="${CSS.escape(targetCommentId)}"]`);
      if (!message) return;
      focusedLink.current = linkKey;
      message.scrollIntoView({ block: 'nearest' });
      message.focus({ preventScroll: true });
      void markThreadRead(linkedThread);
    }
    if (onLocate && locatedLink.current !== linkKey) {
      locatedLink.current = linkKey;
      onLocate(linkedThread.root, true);
    }
  });
  const authors = new Map<string, string>();
  if (showFilters) {
    for (const entry of comments) authors.set(entry.authorId, entry.authorName || t('comments.anonymous'));
  }
  const selectedAuthors = new Set(authorIds.filter((id) => authors.has(id)));

  // Sort by the latest activity at opening, then keep existing threads in place as replies arrive.
  let order = orderedThreads?.pageId === pageId ? orderedThreads.ids : undefined;
  if (!open || !showFilters) {
    if (orderedThreads) setOrderedThreads(undefined);
  } else if (!order && scopedThreads.length) {
    order = [...scopedThreads].sort((a, b) => (
      (b.replies.at(-1) ?? b.root).createdAt - (a.replies.at(-1) ?? a.root).createdAt
    )).map(({ root }) => root.id);
    setOrderedThreads({ pageId, ids: order });
  }
  const ranks = new Map(order?.map((id, index) => [id, index]));
  const threads = showFilters ? scopedThreads.filter((thread) => (
    matchesDiscussionStatus(thread, status) &&
    (!selectedAuthors.size || selectedAuthors.has(thread.root.authorId) || thread.replies.some(({ authorId }) => selectedAuthors.has(authorId)))
  )).sort((a, b) => (ranks.get(a.root.id) ?? -1) - (ranks.get(b.root.id) ?? -1)) : scopedThreads;

  if (inline && !canStartThread && !threads.length) return null;
  const panel = (
    <aside className={inline ? 'thread-inline' : `thread-sidebar ${open ? 'open' : ''}`}
      aria-label={inline ? t('comments.pageDiscussion') : undefined} inert={!open}>
      {!inline && <div className="thread-sidebar-header">
        <span className="thread-sidebar-title">
          {scope?.propertyId ? t('comments.propertyTitle', { name: scope.propertyName ?? '' })
            : scope?.pageName ? t('comments.rowDiscussionTitle', { name: scope.pageName })
              : t(scope ? scope.blockId ? 'comments.blockTitle' : 'comments.pageDiscussion' : 'comments.title')}
        </span>
        <button className="thread-sidebar-close" type="button" aria-label={t('comments.close')} onClick={onClose}>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path
              d="M3 3l8 8M11 3l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>}
      {showFilters && (
        <div className="thread-filters">
          <select
            aria-label={t('comments.filterStatus')}
            data-comment-status=""
            value={status}
            onChange={(event) => setStatus(event.currentTarget.value as DiscussionStatus)}
          >
            {discussionStatuses.map((value) => <option key={value} value={value}>{t(`comments.status.${value}`)}</option>)}
          </select>
          <details
            className="thread-author-filter"
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !event.currentTarget.open) return;
              event.stopPropagation();
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
            }}
          >
            <summary data-comment-author="" aria-label={t('comments.filterAuthor')}>
              {selectedAuthors.size ? t('comments.selectedAuthors', { count: selectedAuthors.size }) : t('comments.allAuthors')}
            </summary>
            <div className="thread-author-options">
              <button type="button" data-comment-clear-author="" onClick={() => setAuthorIds([])}>
                {t('comments.allAuthors')}
              </button>
              {[...authors].sort((a, b) => a[1].localeCompare(b[1], locale)).map(([id, name]) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    data-comment-author-id={id}
                    checked={selectedAuthors.has(id)}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setAuthorIds((previous) => checked ? [...previous, id] : previous.filter((value) => value !== id));
                    }}
                  />
                  {name}
                </label>
              ))}
            </div>
          </details>
          {user && (
            <select
              aria-label={t('comments.notificationMode')}
              data-comment-notification-mode=""
              title={t('comments.notificationMode')}
              value={notificationMode}
              disabled={savingNotificationMode}
              onChange={(event) => void changeNotificationMode(event.currentTarget.value as CommentNotificationMode)}
            >
              <option value="replies">{t('comments.notifications.replies')}</option>
              <option value="all">{t('comments.notifications.all')}</option>
            </select>
          )}
        </div>
      )}
      {scope?.textAnchor && (
        <blockquote className="thread-comment-quote thread-comment-selection" data-row-comment-selected-text="">
          {textExcerpt(scope.textAnchor)}
        </blockquote>
      )}
      {(!inline || !!threads.length) && <div className="thread-messages" ref={listRef}>
        {linkKey && loaded && !linkedThread && <p className="thread-empty" role="status">{t('comments.linkTargetMissing')}</p>}
        {threads.length === 0 && <div className="thread-empty">{t(showFilters && scopedThreads.length ? 'comments.filteredEmpty' : 'comments.empty')}</div>}
        {threads.map((threadItem) => (
          <ThreadGroup
            key={`${threadItem.root.id}:${threadItem === linkedThread ? targetCommentId : ''}`}
            readOnly={readOnly}
            thread={threadItem}
            pageId={pageId}
            onUpdate={load}
            menuOpenId={menuOpenId}
            setMenuOpenId={setMenuOpenId}
            menuRef={menuRef}
            userId={user?.id}
            onEmojiOpen={handleEmojiOpen}
            onReactPill={handleReact}
            locale={locale}
            t={t}
            publicLink={publicLink}
            onError={reportError}
            onRead={markThreadRead}
            onUnread={markThreadUnread}
            onCopyLink={(id) => void copyCommentLink(id)}
            targetCommentId={threadItem === linkedThread ? targetCommentId : undefined}
            onLocate={onLocate && ((root) => {
              if (window.matchMedia('(max-width: 700px)').matches) onClose();
              onLocate(root);
            })}
          />
        ))}
      </div>}
      {copiedLink && <p className="thread-link-status" role="status">{t('comments.linkCopied')}</p>}
      {clipboardFallback && (
        <div className="thread-link-status">
          <label>
            {t('comments.commentLink')}
            <input readOnly value={clipboardFallback} onFocus={(event) => event.currentTarget.select()} />
          </label>
        </div>
      )}
      {commentError && <p className="thread-action-error" role="alert">{commentError}</p>}
      {canStartThread && (
        <div className="thread-input">
          <textarea
            ref={inputRef}
            className="thread-input-field"
            placeholder={t('comments.newCommentPlaceholder')}
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            rows={1}
          />
          <button
            className="thread-input-send"
            type="button"
            aria-label={t('comments.send')}
            onClick={submit}
            disabled={submitting || !text.trim()}
          >
            <SendIcon />
          </button>
        </div>
      )}
      {!readOnly &&
        emojiPickerFor &&
        emojiPickerPos &&
        createPortal(
          <div
            ref={emojiPickerRef}
            style={{
              position: 'fixed',
              top: emojiPickerPos.top,
              left: emojiPickerPos.left,
              zIndex: 10000,
            }}
          >
            <EmojiPicker
              onSelect={handleEmojiSelect}
              onClose={() => {
                setEmojiPickerFor(null);
                setEmojiPickerPos(null);
              }}
            />
          </div>,
          portalContainer ?? document.body,
        )}
    </aside>
  );
  return <CommentPortalContext.Provider value={portalContainer ?? null}>{panel}</CommentPortalContext.Provider>;
}
