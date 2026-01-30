import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import type { Comment } from '../lib/api';

function Tooltip({ text, anchorRef }: { text: string; anchorRef: React.RefObject<HTMLElement | null> }) {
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
    // 위로 넘치면 아래에 표시
    if (top < 4) top = r.bottom + gap;
    // 좌우 클램핑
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

function ActionBtn({ tooltip, onClick, children }: {
  tooltip: string;
  onClick?: () => void;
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

interface Props {
  pageId: string;
  open: boolean;
  onClose: () => void;
}

export function Comments({ pageId, open, onClose }: Props) {
  const { user } = useAppContext();
  const [comments, setComments] = useState<Comment[]>([]);
  const [text, setText] = useState('');
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.fetchComments(pageId)
      .then(data => setComments(data.comments))
      .catch(() => setComments([]));
  }, [pageId]);

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [comments, open]);

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 200);
    }
  }, [open]);

  const submit = async () => {
    if (!text.trim()) return;
    const result = await api.addComment(pageId, text.trim());
    setComments(prev => [...prev, result.comment]);
    setText('');
  };

  const remove = async (id: string) => {
    setMenuOpenId(null);
    await api.deleteComment(pageId, id);
    setComments(prev => prev.filter(c => c.id !== id));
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

  return (
      <aside className={`thread-sidebar ${open ? 'open' : ''}`}>
        <div className="thread-sidebar-header">
          <span className="thread-sidebar-title">댓글</span>
          <button className="thread-sidebar-close" onClick={onClose}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
            </svg>
          </button>
        </div>
        <div className="thread-messages" ref={listRef}>
          {comments.length === 0 && (
            <div className="thread-empty">아직 댓글이 없습니다.</div>
          )}
          {comments.map(c => (
            <div key={c.id} className="thread-msg">
              <div className="thread-msg-avatar">
                {c.authorName ? c.authorName.charAt(0).toUpperCase() : '?'}
              </div>
              <div className="thread-msg-content">
                <div className="thread-msg-meta">
                  <span className="thread-msg-author">{c.authorName || '익명'}</span>
                  <span className="thread-msg-time">{timeAgo(c.createdAt)}</span>
                </div>
                <div className="thread-msg-text">{c.text}</div>
              </div>
              {/* Notion-style hover actions */}
              <div className="thread-msg-actions">
                <ActionBtn tooltip="이모지 추가">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25"/>
                    <circle cx="5.8" cy="6.8" r="0.9" fill="currentColor"/>
                    <circle cx="10.2" cy="6.8" r="0.9" fill="currentColor"/>
                    <path d="M5.5 9.8c.7 1.1 1.5 1.5 2.5 1.5s1.8-.4 2.5-1.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round"/>
                  </svg>
                </ActionBtn>
                <ActionBtn tooltip="해결" onClick={() => remove(c.id)}>
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path d="M3.5 8.5l3 3 6-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </ActionBtn>
                <div className="thread-msg-action-wrap" ref={menuOpenId === c.id ? menuRef : undefined}>
                  <ActionBtn
                    tooltip="추가 작업"
                    onClick={() => setMenuOpenId(menuOpenId === c.id ? null : c.id)}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <circle cx="3.5" cy="8" r="1.25" fill="currentColor"/>
                      <circle cx="8" cy="8" r="1.25" fill="currentColor"/>
                      <circle cx="12.5" cy="8" r="1.25" fill="currentColor"/>
                    </svg>
                  </ActionBtn>
                  {menuOpenId === c.id && (
                    <div className="thread-msg-dropdown">
                      {user && c.authorId === user.id && (
                        <button className="thread-msg-dropdown-item danger" onClick={() => remove(c.id)}>
                          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                            <path d="M2.5 4h9M5.5 2.5h3a.75.75 0 01.75.75V4h-4.5V3.25a.75.75 0 01.75-.75z" stroke="currentColor" strokeWidth="1.1"/>
                            <path d="M3.5 4l.4 7a1 1 0 001 .95h4.2a1 1 0 001-.95l.4-7" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round"/>
                            <path d="M5.75 6.5v3M8.25 6.5v3" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round"/>
                          </svg>
                          삭제
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
        <div className="thread-input">
          <textarea
            ref={inputRef}
            className="thread-input-field"
            placeholder="댓글 작성..."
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
      </aside>
  );
}
