import { useState, useEffect, useRef } from 'react';
import { useAppContext } from '../App';
import * as api from '../lib/api';
import type { Comment } from '../lib/api';

interface Props {
  pageId: string;
}

export function Comments({ pageId }: Props) {
  const { user } = useAppContext();
  const [comments, setComments] = useState<Comment[]>([]);
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    api.fetchComments(pageId)
      .then(data => setComments(data.comments))
      .catch(() => setComments([]));
  }, [pageId]);

  const submit = async () => {
    if (!text.trim()) return;
    const result = await api.addComment(pageId, text.trim());
    setComments(prev => [...prev, result.comment]);
    setText('');
  };

  const remove = async (id: string) => {
    await api.deleteComment(pageId, id);
    setComments(prev => prev.filter(c => c.id !== id));
  };

  const initial = user?.username ? user.username.charAt(0).toUpperCase() : '?';

  return (
    <div className="comments-inline">
      {/* Existing comments */}
      {comments.length > 0 && (
        <div className="comments-thread">
          {comments.map(c => (
            <div key={c.id} className="comment">
              <div className="comment-avatar">{c.authorName ? c.authorName.charAt(0).toUpperCase() : '?'}</div>
              <div className="comment-body">
                <div className="comment-header">
                  <span className="comment-author">{c.authorName}</span>
                  <span className="comment-date">{new Date(c.createdAt).toLocaleString('ko-KR')}</span>
                  {user && c.authorId === user.id && (
                    <button className="comment-delete" onClick={() => remove(c.id)}>&times;</button>
                  )}
                </div>
                <div className="comment-text">{c.text}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Input bar */}
      <div className={`comment-bar ${focused ? 'focused' : ''}`}>
        <div className="comment-bar-avatar">{initial}</div>
        {focused ? (
          <div className="comment-bar-input-wrap">
            <textarea
              ref={inputRef}
              className="comment-bar-textarea"
              placeholder="댓글 작성..."
              value={text}
              onChange={e => setText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
              onBlur={() => { if (!text.trim()) setFocused(false); }}
              rows={2}
              autoFocus
            />
            <div className="comment-bar-actions">
              <button
                className="comment-bar-send"
                onClick={submit}
                disabled={!text.trim()}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M14 8L2 2l2 6-2 6 12-6z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round"/>
                </svg>
              </button>
            </div>
          </div>
        ) : (
          <button className="comment-bar-placeholder" onClick={() => setFocused(true)}>
            댓글 추가
          </button>
        )}
      </div>
    </div>
  );
}
