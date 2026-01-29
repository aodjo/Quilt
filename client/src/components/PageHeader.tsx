import { useState, useRef, useEffect } from 'react';
import { useAppContext } from '../App';

interface Props {
  pageId: string;
  onRefresh: () => void;
}

export function PageHeader({ pageId, onRefresh }: Props) {
  const { pages, updatePage } = useAppContext();
  const page = pages[pageId];
  const title = page?.title || '제목 없음';
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { setValue(title); }, [title]);
  useEffect(() => { if (editing) inputRef.current?.select(); }, [editing]);

  const handleSubmit = async () => {
    setEditing(false);
    if (value === title || !value.trim()) { setValue(title); return; }
    await updatePage(pageId, { title: value.trim() });
    onRefresh();
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        className="page-title page-title-input"
        value={value}
        onChange={e => setValue(e.target.value)}
        onBlur={handleSubmit}
        onKeyDown={e => { if (e.key === 'Enter') handleSubmit(); if (e.key === 'Escape') { setValue(title); setEditing(false); } }}
      />
    );
  }

  return (
    <h1 className="page-title" onClick={() => setEditing(true)} title="클릭하여 이름 변경">
      {title}
    </h1>
  );
}
