import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import * as api from '../lib/api';
import type { CollaborationClient } from '../lib/editor/collaboration';
import { editedTime } from '../lib/editedTime';
import { parseContent, isParseError } from '../lib/editor/serialization';
import { compareDocumentVersions } from '../lib/editor/documentHistoryDiff';
import type { Block } from '../lib/editor/types';
import { ReadOnlyBlocks } from './PublishedPage';
import { useI18n } from '../i18n';
import { DatabaseSnapshot } from './database/DatabaseSurface';

function useHistoryContent(pageId: string, filename: string | null) {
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
  return { content, failed };
}

function parseHistorySnapshot(content: string):
  { kind: 'document'; blocks: Block[] } | { kind: 'database' } | { kind: 'raw' } {
  try {
    const trimmed = content.trim();
    if (!trimmed || /^\[\s*\]$/.test(trimmed)) return { kind: 'document', blocks: [] };
    if (trimmed.startsWith('{')) {
      const candidate = JSON.parse(content);
      if (candidate?.schema && Array.isArray(candidate.rows)) return { kind: 'database' };
      if (candidate?.format !== 'markdown' || typeof candidate.content !== 'string')
        return { kind: 'raw' };
      if (!candidate.content.trim()) return { kind: 'document', blocks: [] };
    }
    const blocks = parseContent(content);
    return isParseError(blocks) ? { kind: 'raw' } : { kind: 'document', blocks };
  } catch {
    return { kind: 'raw' };
  }
}

function HistoryComparison({ pageId, baseline, blocks }: {
  pageId: string;
  baseline: string;
  blocks: Block[];
}) {
  const { t } = useI18n();
  const { content, failed } = useHistoryContent(pageId, baseline);
  const preview = useRef<HTMLDivElement>(null);
  const [activeChange, setActiveChange] = useState<{ index: number; id: string }>();
  const comparison = useMemo(() => {
    if (content === null) return null;
    const previous = parseHistorySnapshot(content);
    return previous.kind === 'document' ? compareDocumentVersions(previous.blocks, blocks) : null;
  }, [content, blocks]);
  const changeCount = comparison?.changes.size ?? 0;
  const changeIndex = activeChange?.index ?? -1;
  const navigateChanges = (index: number) => {
    const block = preview.current?.querySelectorAll<HTMLElement>('[data-history-change]')[index];
    if (!block?.dataset.blockId) return;
    setActiveChange({ index, id: block.dataset.blockId });
    block.scrollIntoView({ block: 'nearest' });
  };
  return (
    <div className="document-history-comparison">
      {failed || (content !== null && !comparison) ? (
        <p role="status">{t('history.comparisonUnavailable')}</p>
      ) : content === null ? (
        <p role="status">{t('history.comparisonLoading')}</p>
      ) : comparison?.changes.size === 0 ? (
        <p role="status">{t('history.noChanges')}</p>
      ) : null}
      {changeCount > 0 && (
        <div className="document-history-change-navigation" role="group" aria-label={t('history.changeNavigation')}>
          <span role="status">
            {changeIndex === -1
              ? t('history.changeCount', { count: changeCount })
              : t('history.changePosition', { index: changeIndex + 1, count: changeCount })}
          </span>
          <button type="button" aria-label={t('history.previousChange')} title={t('history.previousChange')}
            disabled={changeIndex <= 0} onClick={() => navigateChanges(changeIndex - 1)}>
            <ChevronUp size={15} aria-hidden="true" />
          </button>
          <button type="button" aria-label={t('history.nextChange')} title={t('history.nextChange')}
            disabled={changeIndex >= changeCount - 1} onClick={() => navigateChanges(changeIndex + 1)}>
            <ChevronDown size={15} aria-hidden="true" />
          </button>
        </div>
      )}
      <div ref={preview}>
        <ReadOnlyBlocks
          blocks={comparison?.blocks ?? blocks}
          history={comparison ? { changes: comparison.changes, activeBlock: activeChange?.id } : undefined}
        />
      </div>
    </div>
  );
}

function HistoryPreview({ pageId, filename, baseline, baselineDate, showChanges, onToggleChanges, restoreAction }: {
  pageId: string;
  filename: string | null;
  baseline?: string;
  baselineDate?: string;
  showChanges: boolean;
  onToggleChanges: (show: boolean) => void;
  restoreAction?: ReactNode;
}) {
  const { t } = useI18n();
  const { content, failed } = useHistoryContent(pageId, filename);
  const snapshot = useMemo(() => content === null ? null : parseHistorySnapshot(content), [content]);
  if (failed) return <p role="alert">{t('history.failed')}</p>;
  if (content === null || !snapshot) return <p role="status">{t('common.loading')}</p>;
  if (snapshot.kind === 'database') return <DatabaseSnapshot content={content} />;
  if (snapshot.kind === 'raw') return <pre>{content}</pre>;

  return (
    <>
      {restoreAction}
      {baseline && (
        <div className="document-history-compare-controls">
          <label>
            <input
              type="checkbox"
              data-history-show-changes
              checked={showChanges}
              onChange={(event) => onToggleChanges(event.currentTarget.checked)}
            />
            {t('history.showChanges')}
          </label>
          {showChanges && baselineDate && <span>{t('history.comparisonBaseline', { date: baselineDate })}</span>}
        </div>
      )}
      {baseline && showChanges ? (
        <HistoryComparison key={baseline} pageId={pageId} baseline={baseline} blocks={snapshot.blocks} />
      ) : (
        <ReadOnlyBlocks blocks={snapshot.blocks} />
      )}
    </>
  );
}

type RestoreDocument = {
  canStart: () => boolean;
  onRestored: () => Promise<boolean>;
};

function HistoryDialog({
  pageId,
  data,
  loaded,
  failed,
  busySaving,
  restore,
  onRefresh,
  onClose,
}: {
  pageId: string;
  data: api.DocumentHistoryData;
  loaded: boolean;
  failed: boolean;
  busySaving: boolean;
  restore?: RestoreDocument;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const currentButton = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showChanges, setShowChanges] = useState(true);
  const [confirmation, setConfirmation] = useState<{ filename: string; revision: number } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const [notice, setNotice] = useState<{ message: string; error?: boolean } | null>(null);
  const { versions, updatedAt, contentUpdatedAt } = data;
  const selectedIndex = versions.findIndex((version) => version.filename === selected);
  const selectedVersion = versions[selectedIndex];
  const precedingVersion = selected === null ? versions[0] : selectedVersion && versions[selectedIndex + 1];
  const [versionDate, preciseVersionDate] = useMemo(() => [
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }),
    new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric',
      second: 'numeric', fractionalSecondDigits: 3,
    }),
  ], [locale]);
  const repeatedSeconds = useMemo(() => {
    const seen = new Set<number>();
    const repeated = new Set<number>();
    for (const { createdAt } of versions) {
      const second = Math.floor(createdAt / 1000);
      if (seen.has(second)) repeated.add(second);
      seen.add(second);
    }
    return repeated;
  }, [versions]);
  const date = (value: number) =>
    (repeatedSeconds.has(Math.floor(value / 1000)) ? preciseVersionDate : versionDate).format(value);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    if (confirmation) cancelButton.current?.focus();
  }, [confirmation]);
  const cancel = () => {
    setConfirmation(null);
    requestAnimationFrame(() => {
      if (restoreButton.current && !restoreButton.current.disabled) restoreButton.current.focus();
      else currentButton.current?.focus();
    });
  };
  const dismiss = () => {
    if (restoring) return;
    if (confirmation) cancel();
    else onClose();
  };
  const startRestore = () => {
    if (!selected || typeof contentUpdatedAt !== 'number' || !restore || !loaded || failed) return;
    if (!restore.canStart()) {
      setNotice({ message: t('history.restoreBlocked'), error: true });
      return;
    }
    setNotice(null);
    setConfirmation({ filename: selected, revision: contentUpdatedAt });
  };
  const confirmRestore = async () => {
    if (!restore || !confirmation || restoring) return;
    if (!restore.canStart()) {
      setNotice({ message: t('history.restoreBlocked'), error: true });
      return;
    }
    setNotice(null);
    setRestoring(true);
    try {
      const result = await api.restoreHistoryVersion(pageId, confirmation.filename, confirmation.revision);
      const synced = !result.restored || await restore.onRestored().catch(() => false);
      setConfirmation(null);
      setSelected(null);
      setRefreshCount((count) => count + 1);
      setNotice({
        message: t(!synced ? 'history.restoreReload' : result.restored ? 'history.restoreSucceeded' : 'history.restoreUnchanged'),
      });
      onRefresh();
      requestAnimationFrame(() => currentButton.current?.focus());
    } catch (error) {
      if (error instanceof api.ApiError && error.status === 409) {
        setNotice({ message: t('history.restoreConflict'), error: true });
        setConfirmation(null);
        onRefresh();
        requestAnimationFrame(() => currentButton.current?.focus());
      } else {
        setNotice({ message: t('history.restoreFailed'), error: true });
      }
    } finally {
      setRestoring(false);
    }
  };
  const feedback = notice && (
    <p className="document-history-feedback" role={notice.error ? 'alert' : 'status'}>
      {notice.message}
    </p>
  );
  return createPortal(
    <dialog
      ref={dialog}
      className="document-history-dialog"
      aria-labelledby="document-history-title"
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <header>
        <h2 id="document-history-title">{t('history.title')}</h2>
        <button type="button" autoFocus onClick={dismiss} disabled={restoring} aria-label={t('history.close')}>
          <X size={18} />
        </button>
      </header>
      <div className="document-history-body" inert={!!confirmation}>
        <nav aria-label={t('history.versions')}>
          <button ref={currentButton} type="button" aria-pressed={selected === null} onClick={() => setSelected(null)}>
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
          {!confirmation && feedback}
          <HistoryPreview
            key={selected ?? `current-${updatedAt}-${contentUpdatedAt}-${refreshCount}`}
            pageId={pageId}
            filename={selected}
            baseline={precedingVersion?.filename}
            baselineDate={precedingVersion ? date(precedingVersion.createdAt) : undefined}
            showChanges={showChanges && !confirmation}
            onToggleChanges={setShowChanges}
            restoreAction={restore && selectedVersion && typeof contentUpdatedAt === 'number' ? (
              <div className="document-history-restore">
                <button
                  ref={restoreButton}
                  type="button"
                  data-history-restore
                  disabled={busySaving || !loaded || failed}
                  onClick={startRestore}
                >
                  {t('history.restore')}
                </button>
                {busySaving && <span role="status">{t('history.restoreBlocked')}</span>}
              </div>
            ) : undefined}
          />
        </article>
      </div>
      {confirmation && (
        <div className="document-history-confirm-layer">
          <section
            className="document-history-confirm"
            role="alertdialog"
            aria-labelledby="document-history-confirm-title"
            aria-describedby="document-history-confirm-description"
            aria-busy={restoring}
          >
            <h3 id="document-history-confirm-title">{t('history.restoreTitle')}</h3>
            <p id="document-history-confirm-description">
              {t('history.restoreDescription', { date: date(selectedVersion?.createdAt ?? updatedAt) })}
            </p>
            {feedback}
            {busySaving && !restoring && <p role="status">{t('history.restoreBlocked')}</p>}
            <div className="document-history-confirm-actions">
              <button ref={cancelButton} type="button" data-history-restore-cancel onClick={cancel} disabled={restoring}>
                {t('common.cancel')}
              </button>
              <button
                className="document-primary-button"
                type="button"
                data-history-restore-confirm
                onClick={() => void confirmRestore()}
                disabled={busySaving || restoring}
              >
                {t(restoring ? 'history.restoring' : 'history.restoreConfirm')}
              </button>
            </div>
          </section>
        </div>
      )}
    </dialog>,
    document.body,
  );
}

export interface DocumentHistoryHandle {
  open(invoker?: HTMLElement): boolean;
}

export function DocumentHistory({
  ref,
  pageId,
  updatedAt,
  client,
  pending,
  saving,
  readOnly,
  restore,
}: {
  ref?: Ref<DocumentHistoryHandle>;
  pageId: string;
  updatedAt: number;
  client: CollaborationClient | null;
  pending: boolean;
  saving: boolean;
  readOnly: boolean;
  restore?: RestoreDocument;
}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<api.DocumentHistoryData>({
    versions: [],
    updatedAt,
  });
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const openHistory = useCallback((invoker?: HTMLElement | null) => {
    if (readOnly || denied) return false;
    if (open) return true;
    returnFocus.current = invoker ?? trigger.current;
    // The toolbar can still hold the revision from before a peer's edit.
    // Only offer restoration against a revision fetched for this opening.
    setLoaded(false);
    setFailed(false);
    setOpen(true);
    return true;
  }, [readOnly, denied, open]);
  useImperativeHandle(ref, () => ({ open: openHistory }), [openHistory]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (readOnly) return;
    let active = true;
    let requestSequence = 0;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const sequence = ++requestSequence;
      try {
        const result = await api.fetchHistory(pageId);
        if (active && sequence === requestSequence) {
          setData(result);
          setDenied(false);
          setFailed(false);
          setLoaded(true);
        }
      } catch (error) {
        if (active && sequence === requestSequence) {
          setFailed(true);
          if (error instanceof api.ApiError && error.status === 403) {
            setDenied(true);
            setOpen(false);
          }
        }
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 400);
    };
    if (open) void refresh();
    else schedule();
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
  }, [pageId, client, pending, saving, readOnly, updatedAt, open, refreshCount]);
  const editedAt = Math.max(updatedAt, data.updatedAt);
  const label = t('history.edited', { time: editedTime(editedAt, now, locale) });
  const tooltip = new Intl.DateTimeFormat(locale, {
    dateStyle: 'long',
    timeStyle: 'medium',
  }).format(editedAt);
  const close = () => {
    setOpen(false);
    const target = returnFocus.current;
    returnFocus.current = null;
    requestAnimationFrame(() => (target?.isConnected ? target : trigger.current)?.focus());
  };
  return (
    <>
      {readOnly || denied ? (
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
          onClick={() => openHistory()}
        >
          {label}
        </button>
      )}
      {open && !readOnly && !denied && (
        <HistoryDialog
          pageId={pageId}
          data={data}
          loaded={loaded}
          failed={failed}
          busySaving={pending || saving}
          restore={restore}
          onRefresh={() => {
            setLoaded(false);
            setRefreshCount((count) => count + 1);
          }}
          onClose={close}
        />
      )}
    </>
  );
}
