import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Database, Table2, X } from 'lucide-react';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import type { DbData, DbView } from '../../lib/api';
import { linkedDatabasePages } from '../../lib/linkedDatabasePages';
import { normalizeSearch } from '../../lib/searchText';
import './linked-database.css';

export function LinkedDatabasePicker({
  pageId,
  onInsert,
  onClose,
}: {
  pageId: string;
  onInsert: (linkId: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const [workspaceId] = useState(api.getWorkspaceId);
  const [source, setSource] = useState<{ id: string; path: string }>();
  const [data, setData] = useState<DbData>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const attempts = useRef(new Map<string, DbView>());
  const insertion = useRef(false);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    void api
      .fetchDatabase(source.id, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setData(next);
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : t('db.loadFailed'));
      });
    return () => controller.abort();
  }, [source, t]);

  const candidates = linkedDatabasePages(
    pages,
    'database',
    pages[pageId]?.workspaceId ?? workspaceId,
    t('common.untitled'),
  ).filter((item) => normalizeSearch(item.path).includes(normalizeSearch(query)));

  const back = () => {
    setSource(undefined);
    setData(undefined);
    setError('');
    requestAnimationFrame(() => search.current?.focus());
  };

  const insert = async (copy?: DbView) => {
    if (!data || !source || insertion.current) return;
    const key = `${source.id}:${copy?.id ?? ''}`;
    const id = crypto.randomUUID();
    const name =
      copy?.id === 'default' && copy.name === 'Table'
        ? t('dbx.layout.table')
        : (copy?.name ?? t('dbx.layout.table'));
    const view =
      attempts.current.get(key) ??
      (copy
        ? { ...copy, id, name }
        : {
            id,
            name,
            type: 'table',
            filters: [],
            filterMode: 'and',
            sorts: [],
            hiddenProperties: [],
            propertyOrder: data.schema.properties.map((property) => property.id),
            widths: {},
          });
    attempts.current.set(key, view);
    insertion.current = true;
    setBusy(true);
    setError('');
    try {
      const saved = await api.saveLinkedDatabaseView(source.id, pageId, view, workspaceId, true);
      onInsert(saved.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
      insertion.current = false;
    }
  };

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
            <h2>{t('dbx.link.insert')}</h2>
            {source && <p>{source.path}</p>}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label={t('dbx.close')}>
            <X size={18} />
          </button>
        </header>
        {error && <p role="alert">{error}</p>}
        {source ? (
          <>
            <button type="button" onClick={back} disabled={busy}>
              <ArrowLeft size={14} aria-hidden="true" />
              {t('dbx.link.differentSource')}
            </button>
            {data ? (
              <div className="quilt-linked-picker-options">
                <button type="button" onClick={() => void insert()} disabled={busy}>
                  <Table2 size={15} aria-hidden="true" />
                  {t('dbx.link.newTable')}
                </button>
                {data.views.filter(({ type }) => type !== 'dashboard').map((view) => {
                  const name =
                    view.id === 'default' && view.name === 'Table'
                      ? t('dbx.layout.table')
                      : view.name;
                  return (
                    <button
                      key={view.id}
                      type="button"
                      onClick={() => void insert(view)}
                      disabled={busy}
                    >
                      {t('dbx.link.copyView', { name })}
                    </button>
                  );
                })}
              </div>
            ) : (
              !error && <p role="status">{t('common.loading')}</p>
            )}
          </>
        ) : (
          <>
            <input
              ref={search}
              autoFocus
              type="search"
              aria-label={t('dbx.link.searchDatabases')}
              placeholder={t('dbx.link.searchDatabases')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="quilt-linked-picker-options">
              {candidates.map((candidate) => (
                <button key={candidate.id} type="button" onClick={() => setSource(candidate)}>
                  <Database size={15} aria-hidden="true" />
                  {candidate.path}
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
