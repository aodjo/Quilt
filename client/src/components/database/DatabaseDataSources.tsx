import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Database, Link2, X } from 'lucide-react';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { linkedDatabasePages } from '../../lib/linkedDatabasePages';
import { normalizeSearch } from '../../lib/searchText';
import type { DatabaseSourceView } from '../../../../worker/src/lib/database-linked';
import './linked-database.css';

export function DatabaseDataSources({ hostId, title, viewCount, views, workspaceId, onLink, onUnlink, onClose }: {
  hostId: string;
  title: string;
  viewCount: number;
  views: DatabaseSourceView[];
  workspaceId: string | null;
  onLink: (sourceId: string, linkId: string) => Promise<void>;
  onUnlink: (linkId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const pendingIds = useRef(new Map<string, string>());
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const groups = new Map<string, { id: string; title: string; count: number }>();
  for (const view of views) {
    const key = view.sourceId ?? view.id;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { id: view.id, title: view.sourceId ? view.sourceTitle || t('common.untitled') : t('dbx.dataSources.unavailable'), count: 1 });
  }
  const candidates = picking ? linkedDatabasePages(pages, 'database', pages[hostId]?.workspaceId ?? workspaceId, t('common.untitled'))
    .filter(({ id, path }) => id !== hostId && !groups.has(id) && !pages[id]?.archived && normalizeSearch(path).includes(normalizeSearch(query))) : [];

  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : t('dbx.saveFailed')); }
    finally { setBusy(false); }
  }
  return createPortal(<dialog ref={dialog} className="qdb-chart-drilldown quilt-linked-picker quilt-source-manager"
    aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <div className="qdb-chart-drilldown-card">
      <header>
        {picking && <button type="button" disabled={busy} aria-label={t('dbx.viewPanel.back')} onClick={() => {
          setPicking(false); setQuery(''); setError('');
        }}><ArrowLeft size={16} aria-hidden="true" /></button>}
        <h2 id={titleId}>{t(picking ? 'dbx.dataSources.link' : 'dbx.dataSources.manage')}</h2>
        <button type="button" aria-label={t('dbx.close')} onClick={onClose} disabled={busy}><X size={16} aria-hidden="true" /></button>
      </header>
      {error && <p role="alert">{error}</p>}
      {picking ? <>
        <input type="search" autoFocus value={query} disabled={busy} aria-label={t('dbx.link.searchDatabases')}
          placeholder={t('dbx.link.searchDatabases')} onChange={(event) => setQuery(event.target.value)} />
        <div className="quilt-linked-picker-options">
          {candidates.map(({ id, path }) => <button key={id} type="button" disabled={busy} onClick={() => void perform(async () => {
            const linkId = pendingIds.current.get(id) ?? crypto.randomUUID();
            pendingIds.current.set(id, linkId);
            await onLink(id, linkId);
            onClose();
          })}><Database size={14} aria-hidden="true" />{path}</button>)}
          {!candidates.length && <p>{t('dbx.link.noDatabases')}</p>}
        </div>
      </> : <>
        <section aria-label={t('dbx.dataSources.original')}>
          <h3>{t('dbx.dataSources.original')}</h3>
          <div className="quilt-source-manager-row"><Database size={15} aria-hidden="true" /><span>{title || t('common.untitled')}</span>
            <small>{t('dbx.dataSources.viewCount', { count: viewCount })}</small></div>
        </section>
        <section aria-label={t('dbx.dataSources.linked')}>
          <h3>{t('dbx.dataSources.linked')}</h3>
          {[...groups.values()].map(({ id, title, count }) => <div className="quilt-source-manager-row" key={id}>
            <Link2 size={15} aria-hidden="true" /><span>{title}</span>
            <small>{t('dbx.dataSources.viewCount', { count })}</small>
            <button type="button" disabled={busy} aria-label={t('dbx.dataSources.unlink', { name: title })}
              onClick={() => void perform(() => onUnlink(id))}><X size={14} aria-hidden="true" /></button>
          </div>)}
          <div className="quilt-linked-picker-options"><button type="button" disabled={busy} onClick={() => setPicking(true)}>
            <Link2 size={15} aria-hidden="true" />{t('dbx.dataSources.link')}</button></div>
        </section>
      </>}
    </div>
  </dialog>, document.body);
}
