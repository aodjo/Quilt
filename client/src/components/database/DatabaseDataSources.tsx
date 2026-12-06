import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Database, Link2, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { linkedDatabasePages } from '../../lib/linkedDatabasePages';
import { normalizeSearch } from '../../lib/searchText';
import type { DatabaseSourceView } from '../../../../worker/src/lib/database-linked';
import { PageActionMenu } from '../PageActionMenu';
import './linked-database.css';

export function DatabaseDataSources({ hostId, title, viewCount, views, workspaceId, onCreate, onLink, onRename, onTrash, onUnlink, onClose }: {
  hostId: string;
  title: string;
  viewCount: number;
  views: DatabaseSourceView[];
  workspaceId: string | null;
  onCreate: (sourceId: string) => Promise<void>;
  onLink: (sourceId: string, linkId: string) => Promise<void>;
  onRename: (sourceId: string, name: string) => Promise<void>;
  onTrash: (sourceId: string, viewCount: number) => Promise<void>;
  onUnlink: (linkId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const pendingIds = useRef(new Map<string, string>());
  const creationId = useRef<string>(undefined);
  const [mode, setMode] = useState<'manage' | 'add' | 'link' | 'rename' | 'trash'>('manage');
  const [renaming, setRenaming] = useState<string>();
  const [trashing, setTrashing] = useState<{ id: string; title: string; count: number }>();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const groups = new Map<string, { id: string; sourceId?: string; title: string; count: number; owned?: boolean }>();
  for (const view of views) {
    const key = view.sourceId ?? view.id;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { id: view.id, sourceId: view.sourceId, owned: view.owned,
      title: view.sourceId ? view.sourceTitle || t('common.untitled') : t('dbx.dataSources.unavailable'), count: 1 });
  }
  const sourceGroups = [...groups.values()];
  const candidates = mode === 'link' ? linkedDatabasePages(pages, 'database', pages[hostId]?.workspaceId ?? workspaceId, t('common.untitled'))
    .filter(({ id, path }) => id !== hostId && !groups.has(id) && !pages[id]?.archived && normalizeSearch(path).includes(normalizeSearch(query))) : [];
  const titles = { manage: 'dbx.dataSources.manage', add: 'dbx.dataSources.add', link: 'dbx.dataSources.link',
    rename: 'dbx.dataSources.rename', trash: 'dbx.dataSources.trashTitle' } as const;

  function show(next: typeof mode) {
    setMode(next);
    setQuery('');
    setError('');
  }
  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : t('dbx.saveFailed')); }
    finally { setBusy(false); }
  }
  return createPortal(<dialog ref={dialog} className="qdb-chart-drilldown quilt-linked-picker quilt-source-manager"
    aria-labelledby={titleId} onCancel={(event) => {
      event.preventDefault();
      if (busy) return;
      if (mode === 'manage') onClose();
      else show('manage');
    }}>
    <div className="qdb-chart-drilldown-card">
      <header>
        {mode !== 'manage' && <button type="button" disabled={busy} aria-label={t('dbx.viewPanel.back')}
          onClick={() => show('manage')}><ArrowLeft size={16} aria-hidden="true" /></button>}
        <h2 id={titleId}>{t(titles[mode], { name: trashing?.title ?? '' })}</h2>
        <button type="button" aria-label={t('dbx.close')} onClick={onClose} disabled={busy}><X size={16} aria-hidden="true" /></button>
      </header>
      {error && <p role="alert">{error}</p>}
      {mode === 'add' && <div className="quilt-linked-picker-options">
        <button type="button" autoFocus disabled={busy} onClick={() => void perform(async () => {
          creationId.current ??= crypto.randomUUID();
          await onCreate(creationId.current);
          onClose();
        })}><Plus size={15} aria-hidden="true" />{t('dbx.dataSources.empty')}</button>
        <button type="button" disabled={busy} onClick={() => show('link')}>
          <Link2 size={15} aria-hidden="true" />{t('dbx.dataSources.link')}</button>
      </div>}
      {mode === 'rename' && renaming && <form className="quilt-linked-picker-options" onSubmit={(event) => {
        event.preventDefault();
        if (busy || !query.trim()) return;
        void perform(async () => {
          await onRename(renaming, query.trim());
          show('manage');
        });
      }}>
        <input autoFocus aria-label={t('dbx.dataSources.name')} value={query} required maxLength={1000}
          onChange={(event) => setQuery(event.target.value)} disabled={busy} />
        <button type="submit" disabled={busy || !query.trim()}>{t('dbx.save')}</button>
      </form>}
      {mode === 'trash' && trashing && <>
        <p>{t('dbx.dataSources.trashMessage', { count: trashing.count })}</p>
        <div className="modal-actions">
          <button type="button" disabled={busy} className="modal-btn" autoFocus
            onClick={() => show('manage')}>{t('dbx.cancel')}</button>
          <button type="button" disabled={busy} className="modal-btn danger" onClick={() => void perform(async () => {
            await onTrash(trashing.id, trashing.count);
            show('manage');
          })}>{t('dbx.dataSources.trashConfirm')}</button>
        </div>
      </>}
      {mode === 'link' && <>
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
      </>}
      {mode === 'manage' && <>
        <section aria-label={t('dbx.dataSources.original')}>
          <h3>{t('dbx.dataSources.original')}</h3>
          <div className="quilt-source-manager-row"><Database size={15} aria-hidden="true" /><span>{title || t('common.untitled')}</span>
            <small>{t('dbx.dataSources.viewCount', { count: viewCount })}</small></div>
          {sourceGroups.filter((group) => group.owned).map((group) => <div className="quilt-source-manager-row" key={group.id}>
            <Database size={15} aria-hidden="true" /><span>{group.title}</span>
            <small>{t('dbx.dataSources.viewCount', { count: group.count })}</small>
            {group.sourceId && <PageActionMenu label={t('dbx.dataSources.actions', { name: group.title })} groups={[
              [{ id: 'rename-source', label: t('dbx.dataSources.rename'), icon: <Pencil size={14} />, disabled: busy, run: () => {
                setRenaming(group.sourceId);
                show('rename');
                setQuery(group.title);
              } }],
              [{ id: 'trash-source', label: t('page.actions.trash'), icon: <Trash2 size={14} />, danger: true, disabled: busy, run: () => {
                if (!group.sourceId) return;
                setTrashing({ id: group.sourceId, title: group.title, count: group.count });
                show('trash');
              } }],
            ]} />}
          </div>)}
          <div className="quilt-linked-picker-options"><button type="button" disabled={busy} onClick={() => show('add')}>
            <Plus size={15} aria-hidden="true" />{t('dbx.dataSources.add')}</button></div>
        </section>
        <section aria-label={t('dbx.dataSources.linked')}>
          <h3>{t('dbx.dataSources.linked')}</h3>
          {sourceGroups.filter((group) => !group.owned).map(({ id, title, count }) => <div className="quilt-source-manager-row" key={id}>
            <Link2 size={15} aria-hidden="true" /><span>{title}</span>
            <small>{t('dbx.dataSources.viewCount', { count })}</small>
            <button type="button" disabled={busy} aria-label={t('dbx.dataSources.unlink', { name: title })}
              onClick={() => void perform(() => onUnlink(id))}><X size={14} aria-hidden="true" /></button>
          </div>)}
          <div className="quilt-linked-picker-options"><button type="button" disabled={busy} onClick={() => show('link')}>
            <Link2 size={15} aria-hidden="true" />{t('dbx.dataSources.link')}</button></div>
        </section>
      </>}
    </div>
  </dialog>, document.body);
}
