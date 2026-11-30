import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import type { Comment, Reaction, User } from '../lib/api';
import { EmojiPicker } from './EmojiPicker';
import { useI18n } from '../i18n';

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
  const [style, setStyle] = useState<React.CSSProperties>({ opacity: 0 });

  useEffect(() => {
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
    setStyle({ top, left, opacity: 1 });
  }, [anchorRef]);

  return createPortal(
    <div ref={tipRef} className="c-tooltip" style={style}>
      {text}
    </div>,
    document.body,
  );
}

function ActionBtn({
  tooltip,
  onClick,
  children,
}: {
  tooltip: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [hover, setHover] = useState(false);
  return (
    <>
      <button
        ref={ref}
        className="thread-msg-action"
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
}: {
  c: Comment;
  isReply?: boolean;
  onResolve?: () => void;
  onReply?: () => void;
  onDelete: () => void;
  onEmojiOpen: (commentId: string, rect: DOMRect) => void;
  onReactPill: (commentId: string, emoji: string) => void;
  menuOpenId: string | null;
  setMenuOpenId: (id: string | null) => void;
  menuRef: React.RefObject<HTMLDivElement | null>;
  userId?: string;
  readOnly?: boolean;
  knownAuthors?: Set<string>;
  locale: 'ko' | 'en';
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const isOwn = userId && c.authorId === userId;
  return (
    <div
      className={`thread-msg ${isReply ? 'thread-msg-reply' : ''} ${c.resolved ? 'thread-msg-resolved' : ''}`}
    >
      <div className="thread-msg-avatar">
        {c.authorName ? c.authorName.charAt(0).toUpperCase() : '?'}
      </div>
      <div className="thread-msg-content">
        <div className="thread-msg-meta">
          <span className="thread-msg-author">{c.authorName || t('comments.anonymous')}</span>
          <span className="thread-msg-time">{timeAgo(c.createdAt, locale, t)}</span>
          {c.resolved && <span className="thread-resolved-badge">{t('comments.resolved')}</span>}
        </div>
        <div className="thread-msg-text">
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
        </div>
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
      {!readOnly && (
        <div className="thread-msg-actions">
          <ActionBtn
            tooltip={t('comments.tooltip.addEmoji')}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              onEmojiOpen(c.id, rect);
            }}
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
            >
              <CheckIcon />
            </ActionBtn>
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
                {isOwn && (
                  <button className="thread-msg-dropdown-item danger" onClick={onDelete}>
                    <TrashIcon /> {t('comments.delete')}
                  </button>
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
}) {
  const [expanded, setExpanded] = useState(false);
  const [showReplyInput, setShowReplyInput] = useState(false);
  const [replyText, setReplyText] = useState('');
  const replyRef = useRef<HTMLTextAreaElement>(null);

  const resolve = async () => {
    await api.resolveComment(pageId, thread.root.id);
    onUpdate();
  };

  const remove = async (id: string) => {
    setMenuOpenId(null);
    await api.deleteComment(pageId, id);
    onUpdate();
  };

  const openReply = (mentionName?: string) => {
    setShowReplyInput(true);
    setExpanded(true);
    if (mentionName) {
      setReplyText(`@${mentionName} `);
    }
    setTimeout(() => replyRef.current?.focus(), 50);
  };

  const submitReply = async () => {
    if (!replyText.trim()) return;
    await api.addComment(pageId, replyText.trim(), thread.root.id);
    setReplyText('');
    setShowReplyInput(false);
    onUpdate();
  };

  const cancelReply = () => {
    setReplyText('');
    setShowReplyInput(false);
  };

  const hasReplies = thread.replies.length > 0;

  const knownAuthors = new Set<string>();
  if (thread.root.authorName) knownAuthors.add(thread.root.authorName);
  for (const r of thread.replies) {
    if (r.authorName) knownAuthors.add(r.authorName);
  }

  return (
    <div className={`thread-group ${thread.root.resolved ? 'thread-group-resolved' : ''}`}>
      <CommentRow
        readOnly={readOnly}
        c={thread.root}
        onResolve={resolve}
        onReply={() => openReply()}
        onDelete={() => remove(thread.root.id)}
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
        <button className="thread-reply-toggle" onClick={() => setExpanded(true)}>
          {t('comments.repliesCount', { count: thread.replies.length })}
        </button>
      )}

      {/* Replies */}
      {expanded && (
        <div className="thread-replies">
          {thread.replies.map((r) => (
            <CommentRow
              readOnly={readOnly}
              key={r.id}
              c={r}
              isReply
              onReply={() => openReply(r.authorName)}
              onDelete={() => remove(r.id)}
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
}

export function Comments({ pageId, open, onClose, readOnly = false, currentUser }: Props) {
  const { locale, t } = useI18n();
  const { user: contextUser } = useAppContext();
  const user = currentUser ?? contextUser;
  const [comments, setComments] = useState<Comment[]>([]);
  const [text, setText] = useState('');
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [emojiPickerFor, setEmojiPickerFor] = useState<string | null>(null);
  const [emojiPickerPos, setEmojiPickerPos] = useState<{ top: number; left: number } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const emojiPickerRef = useRef<HTMLDivElement>(null);

  const load = () => {
    api
      .fetchComments(pageId)
      .then((data) => setComments(data.comments))
      .catch(() => setComments([]));
  };

  useEffect(() => {
    load();
  }, [pageId]);

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [comments, open]);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 200);
  }, [open]);

  const submit = async () => {
    if (!text.trim()) return;
    await api.addComment(pageId, text.trim());
    setText('');
    load();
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
    await api.reactComment(pageId, commentId, emoji);
    load();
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

  const threads = groupThreads(comments);

  return (
    <aside className={`thread-sidebar ${open ? 'open' : ''}`}>
      <div className="thread-sidebar-header">
        <span className="thread-sidebar-title">{t('comments.title')}</span>
        <button className="thread-sidebar-close" onClick={onClose}>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path
              d="M3 3l8 8M11 3l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
      <div className="thread-messages" ref={listRef}>
        {threads.length === 0 && <div className="thread-empty">{t('comments.empty')}</div>}
        {threads.map((threadItem) => (
          <ThreadGroup
            key={threadItem.root.id}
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
          />
        ))}
      </div>
      {!readOnly && (
        <div className="thread-input">
          <textarea
            ref={inputRef}
            className="thread-input-field"
            placeholder={t('comments.newCommentPlaceholder')}
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={1}
          />
          <button className="thread-input-send" onClick={submit} disabled={!text.trim()}>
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
          document.body,
        )}
    </aside>
  );
}
