import { useState, useEffect, useRef } from 'react';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import type { Comment } from '../lib/api';

interface Props {
  pageId: string;
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}시간 전`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}일 전`;
  return new Date(ts).toLocaleDateString('ko-KR');
}

export function Comments({ pageId }: Props) {
  const { user } = useAppContext();
  const [comments, setComments] = useState<Comment[]>([]);
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.fetchComments(pageId)
      .then(data => setComments(data.comments))
      .catch(() => setComments([]));
  }, [pageId]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [comments, open]);

  const submit = async () => {
    if (!text.trim()) return;
    const result = await api.addComment(pageId, text.trim());
    setComments(prev => [...prev, result.comment]);
    setText('');
    if (!open) setOpen(true);
  };

  const remove = async (id: string) => {
    await api.deleteComment(pageId, id);
    setComments(prev => prev.filter(c => c.id !== id));
  };

  const handleToggle = () => {
    setOpen(v => !v);
  };

  const count = comments.length;

  return (
    <div className="thread-section">
      {/* Toggle */}
      {count > 0 && !open && (
        <button className="thread-toggle" onClick={handleToggle}>
          <div className="thread-toggle-avatars">
            {[...new Map(comments.map(c => [c.authorId, c.authorName])).entries()]
              .slice(0, 3)
              .map(([id, name]) => (
                <span key={id} className="thread-toggle-avatar">
                  {name ? name.charAt(0).toUpperCase() : '?'}
                </span>
              ))}
          </div>
          <span className="thread-toggle-text">{count}개의 댓글</span>
          <span className="thread-toggle-hint">스레드 보기</span>
        </button>
      )}

      {/* Thread panel */}
      {open && (
        <div className="thread-panel">
          <div className="thread-panel-header">
            <span className="thread-panel-title">스레드</span>
            <button className="thread-panel-close" onClick={() => setOpen(false)}>
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
            </button>
          </div>
          <div className="thread-messages" ref={listRef}>
            {comments.map(c => (
              <div key={c.id} className="thread-msg">
                <div className="thread-msg-avatar">
                  {c.authorName ? c.authorName.charAt(0).toUpperCase() : '?'}
                </div>
                <div className="thread-msg-content">
                  <div className="thread-msg-meta">
                    <span className="thread-msg-author">{c.authorName || '익명'}</span>
                    <span className="thread-msg-time">{timeAgo(c.createdAt)}</span>
                    {user && c.authorId === user.id && (
                      <button className="thread-msg-delete" onClick={() => remove(c.id)}>&times;</button>
                    )}
                  </div>
                  <div className="thread-msg-text">{c.text}</div>
                </div>
              </div>
            ))}
          </div>
          <div className="thread-input">
            <textarea
              ref={inputRef}
              className="thread-input-field"
              placeholder="답글 작성..."
              value={text}
              onChange={e => setText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
              rows={1}
            />
            <button className="thread-input-send" onClick={submit} disabled={!text.trim()}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path d="M2 13V3l12 5-12 5z" fill="currentColor"/>
              </svg>
            </button>
          </div>
        </div>
      )}

      {/* Inline add bar (when no comments or thread closed) */}
      {(!open || count === 0) && (
        <div className="thread-add-bar" onClick={() => { setOpen(true); setTimeout(() => inputRef.current?.focus(), 100); }}>
          <div className="thread-add-avatar">
            {user?.username ? user.username.charAt(0).toUpperCase() : '?'}
          </div>
          <span className="thread-add-text">댓글 추가...</span>
        </div>
      )}
    </div>
  );
}
