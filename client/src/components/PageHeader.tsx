import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';

interface Props {
  pageId: string;
  readOnly?: boolean;
}

export function PageHeader({ pageId, readOnly = false }: Props) {
  const { t } = useI18n();
  const { pages, updatePage } = useAppContext();
  const page = pages[pageId];
  const title = page?.title || t('common.untitled');
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!editing || !input) return;
    const fit = () => {
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
    };
    fit();
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (input.clientWidth !== width) {
        width = input.clientWidth;
        fit();
      }
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [editing, page?.title]);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  if (editing && !readOnly) {
    return (
      <textarea
        ref={inputRef}
        rows={1}
        maxLength={
          page?.type === 'database' || (page?.parentId && pages[page.parentId]?.type === 'database')
            ? 1000
            : undefined
        }
        className="page-title page-title-input"
        value={page?.title ?? ''}
        placeholder={t('common.untitled')}
        aria-label={t('page.renameTitle')}
        onChange={(e) => {
          void updatePage(pageId, { title: e.target.value });
        }}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' || e.key === 'Escape') {
            e.preventDefault();
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <h1
      className="page-title"
      onClick={readOnly ? undefined : () => setEditing(true)}
      title={readOnly ? undefined : t('page.renameTitle')}
    >
      {title}
    </h1>
  );
}
