import { useState, useRef, useEffect } from 'react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';

interface Props {
  pageId: string;
  readOnly?:boolean;
}

export function PageHeader({ pageId,readOnly=false }: Props) {
  const { t } = useI18n();
  const { pages, updatePage } = useAppContext();
  const page = pages[pageId];
  const title = page?.title || t('common.untitled');
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (editing) inputRef.current?.select(); }, [editing]);

  if (editing&&!readOnly) {
    return (
      <input
        ref={inputRef}
        className="page-title page-title-input"
        value={page?.title ?? ''}
        placeholder={t('common.untitled')}
        aria-label={t('page.renameTitle')}
        onChange={e => { void updatePage(pageId, { title: e.target.value }); }}
        onBlur={() => setEditing(false)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' || e.key === 'Escape') setEditing(false);
        }}
      />
    );
  }

  return (
    <h1 className="page-title" onClick={readOnly?undefined:() => setEditing(true)} title={readOnly?undefined:t('page.renameTitle')}>
      {title}
    </h1>
  );
}
