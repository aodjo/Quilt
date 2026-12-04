import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Clock3, FileText, FolderInput, House, Link2, Smile, Star, Trash2, Users, X } from 'lucide-react';
import { MAX_LIBRARY_ACTION_PAGES, type LibrarySection } from '../../../worker/src/lib/library-types';
import type { LibraryMoveDestination } from '../../../worker/src/lib/library-move-types';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { forgetRecentPages } from '../lib/recentPages';
import { normalizeSearch } from '../lib/searchText';
import { useWorkspaces } from '../workspaces';
import { EmojiPicker } from './EmojiPicker';
import { PageActionMenu } from './PageActionMenu';

type Action = 'move' | 'trash' | 'icon';
interface Destination { value: LibraryMoveDestination; title: string; detail?: string }

function LibraryActionDialog({ title, busy, onClose, children }: {
  title: string; busy: boolean; onClose: () => void; children: ReactNode;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return createPortal(<dialog ref={ref} className="library-action-dialog" aria-label={title}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <header><h2>{title}</h2><button type="button" className="library-dialog-close" disabled={busy}
      aria-label={t('search.close')} onClick={onClose}><X size={17} aria-hidden="true" /></button></header>
    {children}
  </dialog>, document.body);
}

export function LibraryBulkActions({ section, selected, onClear, busy, onBusyChange, refreshRecent }: {
  section: LibrarySection;
  selected: api.Page[];
  onClear: () => void;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  refreshRecent: () => Promise<void>;
}) {
  const { favorites, pages, teams, user, refreshPages } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const { t, locale } = useI18n();
  const [action, setAction] = useState<Action>();
  const [query, setQuery] = useState('');
  const [destination, setDestination] = useState<LibraryMoveDestination>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [undo, setUndo] = useState<string[]>([]);
  const ids = selected.map(({ id }) => id);
  const selectedIds = new Set(ids);
  function containingPages(page: api.Page) {
    const parents: api.Page[] = [];
    const visited = new Set([page.id]);
    let id = page.parentId;
    while (id && !visited.has(id)) {
      visited.add(id);
      const item = pages[id];
      if (!item) break;
      parents.push(item);
      id = item.parentId;
    }
    return parents;
  }

  const separateRows = selected.some((page) => page.parentId && pages[page.parentId]?.type === 'database' &&
    !containingPages(page).some(({ id }) => selectedIds.has(id)));
  const overLimit = ids.length > MAX_LIBRARY_ACTION_PAGES;
  const editable = ids.length > 0 && selected.every(({ permission }) => permission === 'edit' || permission === 'full');
  const movable = ids.length > 0 && selected.every(({ permission, archived, wrappedKey }) => permission === 'full' && !archived && !wrappedKey);
  const allFavorited = ids.length > 0 && ids.every((id) => favorites.includes(id));
  const announce = (text: string, receipts: string[] = []) => {
    setMessage(text);
    setUndo(receipts);
  };

  const run = async (operation: () => Promise<void>, refresh = true) => {
    if (busy) return;
    onBusyChange(true);
    setError('');
    try {
      await operation();
      if (refresh) await refreshPages();
    } catch (cause) {
      setError(cause instanceof api.ApiError ? cause.message : t('library.saveFailed'));
    } finally {
      onBusyChange(false);
    }
  };

  const open = (next: Action) => {
    setAction(next);
    setError('');
    setDestination(undefined);
    setQuery('');
  };

  const trash = () => run(async () => {
    const result = await api.trashLibraryPages(workspace.id, ids);
    announce(t('library.trashed', { count: result.trashedIds.length }), result.trashIds);
    setAction(undefined);
    onClear();
    await refreshRecent();
  });

  const restore = () => run(async () => {
    const { restoredIds, remainingTrashIds } = await api.restoreLibraryTrash(workspace.id, undo);
    announce(t(remainingTrashIds.length ? 'library.restoreIncomplete' : 'library.restored', { count: restoredIds.length }), remainingTrashIds);
  });

  const move = (target: LibraryMoveDestination) => run(async () => {
    const { movedIds } = await api.moveLibraryPages(workspace.id, ids, target);
    announce(t(movedIds.length ? 'library.moved' : 'library.sameLocation', { count: movedIds.length }));
    setAction(undefined);
    onClear();
  });

  const icon = (value: string) => run(async () => {
    const { updatedIds } = await api.updateLibraryPageIcons(workspace.id, ids, value);
    announce(t(updatedIds.length ? 'library.iconsChanged' : 'library.sameIcons', { count: updatedIds.length }));
    setAction(undefined);
  });

  const favorite = () => run(async () => {
    if (allFavorited) {
      for (let offset = 0; offset < ids.length; offset += 200)
        await api.removeLibraryFavorites(workspace.id, ids.slice(offset, offset + 200));
    } else {
      await api.addLibraryFavorites(workspace.id, ids);
    }
    onClear();
  });

  const forget = () => run(async () => {
    await api.removeLibraryVisits(workspace.id, ids);
    if (user) forgetRecentPages(user.id, workspace.id, ids);
    await refreshRecent();
    onClear();
  }, false);

  const copy = () => run(async () => {
    await navigator.clipboard.writeText(ids.map((id) => new URL(`/${encodeURIComponent(id)}`, location.origin).href).join('\n'));
    announce(t('library.linksCopied'));
  }, false);

  const teamNames = new Map(teams.map((team) => [team.id, team.isDefault ? t('workspace.sharedPages') : team.name]));
  const pageTitle = (page: api.Page) => page.wrappedKey ? t('workspace.content.protectedPage') : page.title || t('common.untitled');
  const choices: Destination[] = [];
  if (action === 'move') {
    if (user && selected.every(({ ownerId }) => ownerId === user.id))
      choices.push({ title: t('library.private'), value: { kind: 'private' } });
    for (const [teamId, title] of teamNames) choices.push({ title, value: { kind: 'teamspace', teamId } });
    const candidates = Object.values(pages).filter((page) => page.type === 'doc' && !page.archived && !page.wrappedKey &&
      (page.permission === 'full' || page.permission === 'edit') && !selectedIds.has(page.id) &&
      (!page.parentId || pages[page.parentId]?.type !== 'database') &&
      (page.scope === 'personal' ? page.ownerId === user?.id : !!page.teamId && teamNames.has(page.teamId)));
    for (const page of candidates.sort((first, second) => pageTitle(first).localeCompare(pageTitle(second), locale))) {
      const parents = containingPages(page);
      if (parents.some(({ id }) => selectedIds.has(id))) continue;
      const team = page.teamId ? teamNames.get(page.teamId) : undefined;
      const detail = [team, ...parents.reverse().map(pageTitle)].filter(Boolean).join(' / ');
      choices.push({ title: pageTitle(page), detail, value: { kind: 'page', pageId: page.id } });
    }
  }
  const terms = normalizeSearch(query).split(' ').filter(Boolean);
  const filtered = choices.filter(({ title, detail }) => {
    const text = normalizeSearch(`${title} ${detail || ''}`);
    return terms.every((term) => text.includes(term));
  });

  const close = () => { setAction(undefined); setError(''); };
  const limitTitle = overLimit ? t('library.actionLimit', { count: MAX_LIBRARY_ACTION_PAGES }) : undefined;
  const rowTitle = separateRows ? t('library.actionsFromDatabase') : undefined;
  return <>
    {(ids.length > 0 || (!action && error) || message) && <div className="library-bulk-sticky">
      {ids.length > 0 && <div className="library-selection" data-library-bulk-toolbar="">
        <span role="status">{t('library.selected', { count: ids.length })}</span>
        <div className="library-selection-actions">
          <button type="button" className="library-control" data-library-bulk-move="" disabled={busy || !movable || overLimit || separateRows}
            title={limitTitle || rowTitle || (!movable ? t('library.moveRequiresFull') : undefined)} onClick={() => open('move')}>
            <FolderInput size={15} aria-hidden="true" />{t('library.move')}
          </button>
          <button type="button" className="library-control" data-library-bulk-trash="" disabled={busy || !editable || overLimit || separateRows}
            title={limitTitle || rowTitle} onClick={() => selected.some(({ type }) => type === 'database') ? open('trash') : void trash()}>
            <Trash2 size={15} aria-hidden="true" />{t('page.actions.trash')}
          </button>
          <button type="button" className="library-control" data-library-bulk-icon="" disabled={busy || !editable || overLimit}
            title={limitTitle} onClick={() => open('icon')}><Smile size={15} aria-hidden="true" />{t('library.editIcon')}</button>
          {allFavorited && <button className="library-control" type="button" data-library-remove-favorites="" disabled={busy}
            onClick={() => void favorite()}>{t('page.actions.removeFavorite')}</button>}
          <PageActionMenu label={t('library.moreActions')} groups={[[
            { id: 'library-copy-links', label: t('library.copyLinks'), icon: <Link2 size={15} />, disabled: busy, run: () => void copy() },
            ...(!allFavorited ? [{ id: 'library-add-favorites', label: t('page.actions.addFavorite'), icon: <Star size={15} />,
              disabled: busy || overLimit, run: () => void favorite() }] : []),
            ...(section === 'recents' ? [{ id: 'library-forget', label: t('library.removeRecents'), icon: <Clock3 size={15} />,
              disabled: busy || overLimit, run: () => void forget() }] : []),
          ]]} />
          <button type="button" className="library-dialog-close" aria-label={t('library.clearSelection')} disabled={busy} onClick={onClear}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>}
      {!action && error && <p className="library-feedback" role="alert">{error}</p>}
      {message && <div className="library-bulk-status" role="status"><span>{message}</span>
        {undo.length > 0 && <button type="button" className="library-control" data-library-bulk-restore="" disabled={busy}
          onClick={() => void restore()}>{t('trash.restore')}</button>}
        <button type="button" className="library-dialog-close" disabled={busy} aria-label={t('search.close')}
          onClick={() => announce('')}><X size={16} aria-hidden="true" /></button>
      </div>}
    </div>}
    {action && <LibraryActionDialog title={t(action === 'move' ? 'library.move' : action === 'trash' ? 'library.trashDatabase' : 'library.editIcon')}
      busy={busy} onClose={close}>
      {action === 'move' && <>
        <input type="search" className="settings-input library-move-search" data-library-move-search=""
          aria-label={t('library.findDestination')} placeholder={t('library.findDestination')} value={query}
          onChange={(event) => setQuery(event.currentTarget.value)} />
        <fieldset className="library-move-options" disabled={busy} aria-label={t('library.moveDestination')}>
          {filtered.map(({ title, detail, value }) => {
            const key = JSON.stringify(value);
            const Icon = value.kind === 'teamspace' ? Users : value.kind === 'private' ? House : FileText;
            return <label key={key}><input type="radio" name="library-move-target" checked={JSON.stringify(destination) === key}
              data-library-move-team={value.kind === 'teamspace' ? value.teamId : undefined}
              data-library-move-page={value.kind === 'page' ? value.pageId : undefined}
              data-library-move-private={value.kind === 'private' ? '' : undefined} onChange={() => setDestination(value)} />
              <Icon size={16} aria-hidden="true" /><span>{title}{detail && <small>{detail}</small>}</span></label>;
          })}
          {!filtered.length && <p>{t('search.noResults')}</p>}
        </fieldset>
        {destination && <p className="library-action-detail">{t(destination.kind === 'private' ? 'library.privateAccess' : 'library.moveAccess')}</p>}
      </>}
      {action === 'trash' && <p className="library-action-detail">{t('library.trashDatabaseDetail')}</p>}
      {action === 'icon' && <fieldset className="library-icon-options" disabled={busy}>
        <EmojiPicker onClose={() => undefined} onSelect={(choice) => void icon(choice)}
          onRemove={selected.some((page) => !!page.icon) ? () => void icon('') : undefined} />
      </fieldset>}
      {error && <p className="library-feedback" role="alert">{error}</p>}
      {action !== 'icon' && <div className="modal-actions">
        <button type="button" className="modal-btn" disabled={busy} onClick={close}>{t('common.cancel')}</button>
        <button type="button" className={`modal-btn ${action === 'trash' ? 'danger' : 'primary'}`}
          data-library-bulk-confirm="" disabled={busy || (action === 'move' && !destination)} onClick={() => {
            if (action === 'trash') void trash();
            else if (destination) void move(destination);
          }}>{t(action === 'trash' ? 'page.actions.trash' : 'library.move')}</button>
      </div>}
    </LibraryActionDialog>}
  </>;
}
