import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import * as api from '../lib/api';
import type { CollaborationClient } from '../lib/editor/collaboration';
import { editedTime } from '../lib/editedTime';
import { parseContent, isParseError } from '../lib/editor/serialization';
import { ReadOnlyBlocks } from './PublishedPage';
import { useI18n } from '../i18n';
import { DatabaseSnapshot } from './database/DatabaseSurface';

function HistoryPreview({ pageId, filename }: { pageId: string; filename: string | null }) {
  const { t } = useI18n();
  const [content, setContent] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const request = filename ? api.fetchHistoryVersion(pageId, filename) : api.fetchPage(pageId);
    void request
      .then((result) => {
        if (active) setContent(result.content);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [pageId, filename]);
  if (failed) return <p role="alert">{t('history.failed')}</p>;
  if (content === null) return <p role="status">{t('common.loading')}</p>;
  try {
    const candidate = JSON.parse(content);
    if (candidate?.schema && Array.isArray(candidate.rows))
      return <DatabaseSnapshot content={content} />;
  } catch {
    /* Normal document content. */
  }
  const blocks = parseContent(content);
  return isParseError(blocks) ? <pre>{content}</pre> : <ReadOnlyBlocks blocks={blocks} />;
}

function HistoryDialog({
  pageId,
  versions,
  updatedAt,
  loaded,
  failed,
  onClose,
}: {
  pageId: string;
  versions: api.HistoryVersion[];
  updatedAt: number;
  loaded: boolean;
  failed: boolean;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const selectedVersion = versions.find((version) => version.filename === selected);
  const date = (value: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }).format(value);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return createPortal(
    <dialog
      ref={dialog}
      className="document-history-dialog"
      aria-labelledby="document-history-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header>
        <h2 id="document-history-title">{t('history.title')}</h2>
        <button type="button" autoFocus onClick={onClose} aria-label={t('history.close')}>
          <X size={18} />
        </button>
      </header>
      <div className="document-history-body">
        <nav aria-label={t('history.versions')}>
          <button type="button" aria-pressed={selected === null} onClick={() => setSelected(null)}>
            {t('history.current')}
          </button>
          <p>{t('history.versions')}</p>
          {failed ? (
            <p role="alert">{t('history.failed')}</p>
          ) : !loaded ? (
            <p role="status">{t('common.loading')}</p>
          ) : versions.length === 0 ? (
            <p>{t('history.empty')}</p>
          ) : (
            versions.map((version) => (
              <button
                type="button"
                key={version.filename}
                aria-pressed={selected === version.filename}
                onClick={() => setSelected(version.filename)}
              >
                <time dateTime={version.date}>{date(version.createdAt)}</time>
              </button>
            ))
          )}
        </nav>
        <article className="document-history-preview" aria-label={t('history.preview')}>
          <h3>
            {selected
              ? selectedVersion
                ? date(selectedVersion.createdAt)
                : t('history.preview')
              : t('history.current')}
          </h3>
          <HistoryPreview
            key={selected ?? `current-${updatedAt}`}
            pageId={pageId}
            filename={selected}
          />
        </article>
      </div>
    </dialog>,
    document.body,
  );
}

export function DocumentHistory({
  pageId,
  updatedAt,
  client,
  pending,
  saving,
  readOnly,
}: {
  pageId: string;
  updatedAt: number;
  client: CollaborationClient | null;
  pending: boolean;
  saving: boolean;
  readOnly: boolean;
}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ versions: api.HistoryVersion[]; updatedAt: number }>({
    versions: [],
    updatedAt,
  });
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (readOnly) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const result = await api.fetchHistory(pageId);
        if (active) {
          setData(result);
          setFailed(false);
          setLoaded(true);
        }
      } catch {
        if (active) setFailed(true);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 400);
    };
    schedule();
    const unsubscribe = client?.subscribe(schedule);
    const interval = setInterval(schedule, 30000);
    window.addEventListener('focus', schedule);
    return () => {
      active = false;
      clearTimeout(timer);
      clearInterval(interval);
      unsubscribe?.();
      window.removeEventListener('focus', schedule);
    };
  }, [pageId, client, pending, saving, readOnly, updatedAt, open]);
  const editedAt = Math.max(updatedAt, data.updatedAt);
  const label = t('history.edited', { time: editedTime(editedAt, now, locale) });
  const tooltip = new Intl.DateTimeFormat(locale, {
    dateStyle: 'long',
    timeStyle: 'medium',
  }).format(editedAt);
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  return (
    <>
      {readOnly ? (
        <span className="document-edited-time" title={tooltip}>
          {label}
        </span>
      ) : (
        <button
          ref={trigger}
          type="button"
          className="document-edited-time"
          title={tooltip}
          aria-label={t('history.title')}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          {label}
        </button>
      )}
      {open && !readOnly && (
        <HistoryDialog
          pageId={pageId}
          versions={data.versions}
          updatedAt={data.updatedAt}
          loaded={loaded}
          failed={failed}
          onClose={close}
        />
      )}
    </>
  );
}
