import { useState, useRef, useEffect } from 'react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';

interface Props {
  pageId: string;
  onRefresh: () => void;
  readOnly?:boolean;
}

export function PageHeader({ pageId, onRefresh,readOnly=false }: Props) {
  const { t } = useI18n();
  const { pages, updatePage } = useAppContext();
  const page = pages[pageId];
  const title = page?.title || t('common.untitled');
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

  if (editing&&!readOnly) {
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
    <h1 className="page-title" onClick={readOnly?undefined:() => setEditing(true)} title={readOnly?undefined:t('page.renameTitle')}>
      {title}
    </h1>
  );
}
