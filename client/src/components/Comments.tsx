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
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    api.fetchComments(pageId)
      .then(data => setComments(data.comments))
      .catch(() => setComments([]));
  }, [pageId, open]);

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

  return (
    <div className="comments-section">
      <button className="comments-toggle" onClick={() => setOpen(!open)}>
        {open ? '댓글 숨기기' : `댓글 ${comments.length > 0 ? `(${comments.length})` : ''}`}
      </button>

      {open && (
        <div className="comments-panel">
          {comments.length === 0 && <div className="comments-empty">아직 댓글이 없습니다.</div>}
          {comments.map(c => (
            <div key={c.id} className="comment">
              <div className="comment-header">
                <span className="comment-author">{c.author}</span>
                <span className="comment-date">{new Date(c.createdAt).toLocaleString('ko-KR')}</span>
                {user && c.authorId === user.id && (
                  <button className="comment-delete" onClick={() => remove(c.id)}>&times;</button>
                )}
              </div>
              <div className="comment-text">{c.text}</div>
            </div>
          ))}
          <div className="comment-form">
            <textarea
              ref={inputRef}
              className="comment-input"
              placeholder="댓글 작성..."
              value={text}
              onChange={e => setText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
              rows={2}
            />
            <button className="comment-submit" onClick={submit} disabled={!text.trim()}>작성</button>
          </div>
        </div>
      )}
    </div>
  );
}
