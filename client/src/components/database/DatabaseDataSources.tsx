import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Database, FileText, FolderInput, Link2, Pencil, Plus, Table2, Trash2, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import { linkedDatabasePages } from '../../lib/linkedDatabasePages';
import { normalizeSearch } from '../../lib/searchText';
import { fetchSourceViewCopies } from '../../lib/api';
import type { DatabaseSourceView } from '../../../../worker/src/lib/database-linked';
import { PageActionMenu } from '../PageActionMenu';
import { pageMoveAncestors } from '../PageMoveDialog';
import { databaseViewIcons } from './database-view-icons';
import './linked-database.css';

export function DatabaseDataSources({ hostId, title, viewCount, views, workspaceId, onCreate, onLink, onCopyView, onRename, onMove, onTrash, onUnlink, onClose }: {
  hostId: string;
  title: string;
  viewCount: number;
  views: DatabaseSourceView[];
  workspaceId: string | null;
  onCreate: (sourceId: string) => Promise<void>;
  onLink: (sourceId: string, linkId: string) => Promise<void>;
  onCopyView: (linkId: string, sourceViewId: string, viewRevision: string) => Promise<void>;
  onRename: (sourceId: string, name: string) => Promise<void>;
  onMove?: (sourceId: string, destinationId: string, moveViews: boolean, viewCount: number, requestId: string) =>
    Promise<{ databaseId: string; viewId: string }>;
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
  const [mode, setMode] = useState<'manage' | 'add' | 'link' | 'linkView' | 'rename' | 'trash' | 'move' | 'moveConfirm'>('manage');
  const [newLink, setNewLink] = useState<string>();
  const [copyChoices, setCopyChoices] = useState<Awaited<ReturnType<typeof fetchSourceViewCopies>>>();
  const [copyChoicesFailed, setCopyChoicesFailed] = useState(false);
  const [actionSource, setActionSource] = useState<{ id: string; title: string; count: number }>();
  const [destination, setDestination] = useState<{ id: string; path: string }>();
  const [moved, setMoved] = useState<{ databaseId: string; viewId: string }>();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (mode !== 'linkView' || !newLink) return;
    const controller = new AbortController();
    void fetchSourceViewCopies(newLink, controller.signal).then((choices) => {
      if (!controller.signal.aborted) setCopyChoices(choices);
    }, () => {
      if (!controller.signal.aborted) setCopyChoicesFailed(true);
    });
    return () => controller.abort();
  }, [mode, newLink]);

  const groups = new Map<string, { id: string; sourceId?: string; title: string; count: number; owned?: boolean }>();
  for (const view of views) {
    const key = view.sourceId ?? view.id;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { id: view.id, sourceId: view.sourceId, owned: view.owned,
      title: view.sourceId ? view.sourceTitle || t('common.untitled') : t('dbx.dataSources.unavailable'), count: 1 });
  }
  const sourceGroups = [...groups.values()];
  const ownedGroups = sourceGroups.filter((group) => group.owned);
  const canRemoveOwnedSource = viewCount > 0 || ownedGroups.length > 1;
  const activeWorkspace = pages[hostId]?.workspaceId ?? workspaceId;
  const candidates = mode === 'link' ? linkedDatabasePages(pages, 'database', activeWorkspace, t('common.untitled'))
    .filter(({ id, path }) => id !== hostId && !groups.has(id) && !pages[id]?.archived && normalizeSearch(path).includes(normalizeSearch(query))) : [];
  const moveDestinations = mode === 'move' && actionSource ? (['doc', 'database'] as const).flatMap((type) =>
    linkedDatabasePages(pages, type, activeWorkspace, t('common.untitled'), true)).filter(({ id, path }) => {
    const page = pages[id];
    if (id === hostId || id === actionSource.id || page.archived || !normalizeSearch(path).includes(normalizeSearch(query))) return false;
    if (page.type === 'database' && page.parentId && pages[page.parentId]?.type === 'database') return false;
    return !pageMoveAncestors(page, pages).some((parent) => parent.id === actionSource.id);
  }) : [];
  const titles = { manage: 'dbx.dataSources.manage', add: 'dbx.dataSources.add', link: 'dbx.dataSources.link',
    linkView: 'dbx.dataSources.chooseView',
    rename: 'dbx.dataSources.rename', trash: 'dbx.dataSources.trashTitle', move: 'dbx.dataSources.move',
    moveConfirm: 'dbx.dataSources.moveTitle' } as const;

  function show(next: typeof mode) {
    setMode(next);
    setQuery('');
    setError('');
  }
  const back = () => show(mode === 'moveConfirm' ? 'move' : 'manage');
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
      if (mode === 'manage' || mode === 'linkView') onClose();
      else back();
    }}>
    <div className="qdb-chart-drilldown-card">
      <header>
        {mode !== 'manage' && mode !== 'linkView' && <button type="button" disabled={busy} aria-label={t('dbx.viewPanel.back')}
          onClick={back}><ArrowLeft size={16} aria-hidden="true" /></button>}
        <h2 id={titleId}>{t(titles[mode], { name: actionSource?.title ?? '' })}</h2>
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
      {mode === 'rename' && actionSource && <form className="quilt-linked-picker-options" onSubmit={(event) => {
        event.preventDefault();
        if (busy || !query.trim()) return;
        void perform(async () => {
          await onRename(actionSource.id, query.trim());
          show('manage');
        });
      }}>
        <input autoFocus aria-label={t('dbx.dataSources.name')} value={query} required maxLength={1000}
          onChange={(event) => setQuery(event.target.value)} disabled={busy} />
        <button type="submit" disabled={busy || !query.trim()}>{t('dbx.save')}</button>
      </form>}
      {mode === 'trash' && actionSource && <>
        <p>{t('dbx.dataSources.trashMessage', { count: actionSource.count })}</p>
        <div className="modal-actions">
          <button type="button" disabled={busy} className="modal-btn" autoFocus
            onClick={() => show('manage')}>{t('dbx.cancel')}</button>
          <button type="button" disabled={busy} className="modal-btn danger" onClick={() => void perform(async () => {
            await onTrash(actionSource.id, actionSource.count);
            show('manage');
          })}>{t('dbx.dataSources.trashConfirm')}</button>
        </div>
      </>}
      {mode === 'move' && <>
        <input type="search" autoFocus value={query} disabled={busy} aria-label={t('dbx.dataSources.moveSearch')}
          placeholder={t('dbx.dataSources.moveSearch')} onChange={(event) => setQuery(event.target.value)} />
        <div className="quilt-linked-picker-options">
          {moveDestinations.map((target) => <button key={target.id} type="button" disabled={busy} onClick={() => {
            setDestination(target);
            show('moveConfirm');
          }}>
            {pages[target.id].type === 'database' ? <Database size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
            {target.path}
          </button>)}
          {!moveDestinations.length && <p>{t('dbx.moveDialog.noDestinations')}</p>}
        </div>
      </>}
      {mode === 'moveConfirm' && actionSource && destination && onMove && <>
        <p>{t('dbx.dataSources.moveMessage', { destination: destination.path, count: actionSource.count })}</p>
        <div className="quilt-linked-picker-options">
          {[true, false].map((moveViews) => <button key={String(moveViews)} type="button" autoFocus={moveViews}
            disabled={busy} onClick={() => void perform(async () => {
              const key = JSON.stringify([actionSource.id, destination.id, moveViews, actionSource.count]);
              const requestId = pendingIds.current.get(key) ?? crypto.randomUUID();
              pendingIds.current.set(key, requestId);
              setMoved(await onMove(actionSource.id, destination.id, moveViews, actionSource.count, requestId));
              show('manage');
            })}>{t(moveViews ? 'dbx.dataSources.moveBoth' : 'dbx.dataSources.moveOnly', { count: actionSource.count })}</button>)}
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
            setNewLink(linkId);
            show('linkView');
          })}><Database size={14} aria-hidden="true" />{path}</button>)}
          {!candidates.length && <p>{t('dbx.link.noDatabases')}</p>}
        </div>
      </>}
      {mode === 'linkView' && newLink && <div className="quilt-linked-picker-options">
        <button type="button" autoFocus disabled={busy} onClick={onClose}>
          <Table2 size={15} aria-hidden="true" />{t('dbx.dataSources.newTableView')}
        </button>
        {copyChoicesFailed && <p role="status">{t('dbx.dataSources.copyViewsUnavailable')}</p>}
        {!copyChoices && !copyChoicesFailed && <p role="status">{t('common.loading')}</p>}
        {copyChoices?.views.map((view) => {
          const Icon = databaseViewIcons[view.type];
          return <button key={view.id} type="button" disabled={busy} onClick={() => void perform(async () => {
            await onCopyView(newLink, view.id, copyChoices.viewRevision);
            onClose();
          })}><Icon size={15} aria-hidden="true" />{view.name || t('dbx.layout.' + view.type)}</button>;
        })}
      </div>}
      {mode === 'manage' && <>
        {moved && <p role="status">
          <Link to={`/${encodeURIComponent(moved.databaseId)}?view=${encodeURIComponent(moved.viewId)}`} onClick={onClose}>
            {t('dbx.dataSources.openMoved')}
          </Link>
        </p>}
        <section aria-label={t('dbx.dataSources.original')}>
          <h3>{t('dbx.dataSources.original')}</h3>
          {viewCount > 0 && <div className="quilt-source-manager-row"><Database size={15} aria-hidden="true" /><span>{title || t('common.untitled')}</span>
            <small>{t('dbx.dataSources.viewCount', { count: viewCount })}</small>
            {!!ownedGroups.length && <PageActionMenu label={t('dbx.dataSources.actions', { name: title || t('common.untitled') })}
              groups={[onMove ? [{ id: 'move-primary-source', label: t('dbx.dataSources.move'), icon: <FolderInput size={14} />,
                disabled: busy, run: () => {
                  setActionSource({ id: hostId, title: title || t('common.untitled'), count: viewCount });
                  show('move');
                } }] : [], [{ id: 'trash-primary-source', label: t('page.actions.trash'), icon: <Trash2 size={14} />,
                danger: true, disabled: busy, run: () => {
                  setActionSource({ id: hostId, title: title || t('common.untitled'), count: viewCount });
                  show('trash');
                } }]]} />}
          </div>}
          {ownedGroups.map((group) => <div className="quilt-source-manager-row" key={group.id}>
            <Database size={15} aria-hidden="true" /><span>{group.title}</span>
            <small>{t('dbx.dataSources.viewCount', { count: group.count })}</small>
            {group.sourceId && <PageActionMenu label={t('dbx.dataSources.actions', { name: group.title })} groups={[
              [{ id: 'rename-source', label: t('dbx.dataSources.rename'), icon: <Pencil size={14} />, disabled: busy, run: () => {
                if (!group.sourceId) return;
                setActionSource({ id: group.sourceId, title: group.title, count: group.count });
                show('rename');
                setQuery(group.title);
              } }, ...(onMove && canRemoveOwnedSource ? [{ id: 'move-source', label: t('dbx.dataSources.move'), icon: <FolderInput size={14} />, disabled: busy, run: () => {
                if (!group.sourceId) return;
                setActionSource({ id: group.sourceId, title: group.title, count: group.count });
                show('move');
              } }] : [])],
              canRemoveOwnedSource ? [{ id: 'trash-source', label: t('page.actions.trash'), icon: <Trash2 size={14} />, danger: true, disabled: busy, run: () => {
                if (!group.sourceId) return;
                setActionSource({ id: group.sourceId, title: group.title, count: group.count });
                show('trash');
              } }] : [],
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
