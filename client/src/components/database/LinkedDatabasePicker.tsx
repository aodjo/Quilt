import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Database, Plus, X } from 'lucide-react';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { linkedDatabasePages, notifyLinkedDatabaseViewCopied } from '../../lib/linkedDatabasePages';
import { normalizeSearch } from '../../lib/searchText';
import { DatabaseSourceViewChoices } from './DatabaseSourceViewChoices';
import './linked-database.css';

async function connectDocumentSource(sourceId: string, pageId: string, anchorId: string,
  view: api.DbView, workspaceId: string | null, signal: AbortSignal,
) {
  const deadline = Date.now() + 4800;
  while (true) {
    signal.throwIfAborted();
    try {
      return await api.saveLinkedDatabaseView(sourceId, pageId, view, workspaceId, { anchorId, signal });
    } catch (error) {
      const pending = error instanceof api.ApiError && error.details &&
        typeof error.details === 'object' && 'code' in error.details && error.details.code === 'database-block-pending';
      if (!pending || Date.now() >= deadline) throw error;
      await new Promise((resolve) => window.setTimeout(resolve, 250));
    }
  }
}

export function LinkedDatabasePicker({ pageId, anchorId, onConnect, onCreateEmpty, onClose }: {
  pageId: string;
  anchorId: string;
  onConnect: (linkId: string) => void;
  onCreateEmpty?: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const [workspaceId] = useState(api.getWorkspaceId);
  const [linked, setLinked] = useState<{ id: string; title: string }>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const attempts = useRef(new Map<string, api.DbView>());
  const pending = useRef<AbortController>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      pending.current?.abort();
      element?.close();
    };
  }, []);

  const candidates = linkedDatabasePages(pages, 'database', pages[pageId]?.workspaceId ?? workspaceId, t('common.untitled'))
    .filter(({ id, path }) => !pages[id]?.archived && normalizeSearch(path).includes(normalizeSearch(query)));

  const perform = async (action: (signal: AbortSignal) => Promise<void>) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      pending.current = null;
    }
  };

  const connect = (candidate: { id: string; path: string }) => void perform(async (signal) => {
    const view: api.DbView = attempts.current.get(candidate.id) ?? {
      id: crypto.randomUUID(), name: t('dbx.layout.table'), type: 'table', filters: [], filterMode: 'and',
      sorts: [], hiddenProperties: [], propertyOrder: [], widths: {},
    };
    attempts.current.set(candidate.id, view);
    const { id } = await connectDocumentSource(candidate.id, pageId, anchorId, view, workspaceId, signal);
    if (signal.aborted) return;
    onConnect(id);
    setLinked({ id, title: candidate.path });
  });

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-chart-drilldown quilt-linked-picker"
      aria-label={t('dbx.link.insert')}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (!busy && event.currentTarget === event.target) onClose();
      }}
    >
      <div className="qdb-chart-drilldown-card">
        <header>
          <div>
            <h2>{t(linked ? 'dbx.dataSources.chooseView' : 'dbx.link.insert')}</h2>
            {linked && <p>{linked.title}</p>}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label={t('dbx.close')}><X size={18} /></button>
        </header>
        {error && <p role="alert">{error}</p>}
        {linked ? (
          <DatabaseSourceViewChoices linkId={linked.id} busy={busy} onKeep={onClose}
            onCopy={(viewId, revision) => void perform(async (signal) => {
              await api.copySourceView(linked.id, viewId, revision);
              if (signal.aborted) return;
              notifyLinkedDatabaseViewCopied(linked.id);
              onClose();
            })} />
        ) : (
          <>
            <input autoFocus type="search" disabled={busy}
              aria-label={t('dbx.link.searchDatabases')} placeholder={t('dbx.link.searchDatabases')}
              value={query} onChange={(event) => setQuery(event.target.value)} />
            <div className="quilt-linked-picker-options">
              {onCreateEmpty && !query.trim() &&
                <button type="button" disabled={busy} onClick={onCreateEmpty}>
                  <Plus size={15} aria-hidden="true" />{t('dbx.dataSources.empty')}
                </button>}
              {candidates.map((candidate) => (
                <button key={candidate.id} type="button" disabled={busy} onClick={() => connect(candidate)}>
                  <Database size={15} aria-hidden="true" />{candidate.path}
                </button>
              ))}
              {!candidates.length && <p>{t('dbx.link.noDatabases')}</p>}
            </div>
          </>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
