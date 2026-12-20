import { useState } from 'react';
import { Clock3, FolderInput, Link2, Smile, Star, Trash2, X } from 'lucide-react';
import { MAX_LIBRARY_ACTION_PAGES, type LibrarySection } from '../../../worker/src/lib/library-types';
import type { LibraryMoveDestination } from '../../../worker/src/lib/library-move-types';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { forgetRecentPages } from '../lib/recentPages';
import { useWorkspaces } from '../workspaces';
import { EmojiPicker } from './EmojiPicker';
import { PageActionMenu } from './PageActionMenu';
import { LibraryActionDialog, PageMoveDialog, pageMoveAncestors } from './PageMoveDialog';
import { useWorkspaceCopyCompletion } from './WorkspaceCopyCompletion';

type Action = 'move' | 'trash' | 'icon';

export function LibraryBulkActions({ section, selected, onClear, busy, onBusyChange, refreshRecent }: {
  section: LibrarySection;
  selected: api.Page[];
  onClear: () => void;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  refreshRecent: () => Promise<void>;
}) {
  const { favorites, pages, user, refreshPages } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const { t } = useI18n();
  const completeWorkspaceCopy = useWorkspaceCopyCompletion();
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [undo, setUndo] = useState<string[]>([]);
  const ids = selected.map(({ id }) => id);
  const selectedIds = new Set(ids);
  const separateRows = selected.some((page) => page.parentId && pages[page.parentId]?.type === 'database' &&
    !pageMoveAncestors(page, pages).some(({ id }) => selectedIds.has(id)));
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
    {action === 'move' && <PageMoveDialog selected={selected} busy={busy} error={error} onClose={close}
      workspaceCopy={{ onCopied: (result, target) => {
        completeWorkspaceCopy(result, target);
        close();
        onClear();
      } }}
      onMove={(target) => void move(target)} />}
    {(action === 'trash' || action === 'icon') && <LibraryActionDialog title={t(action === 'trash' ? 'library.trashDatabase' : 'library.editIcon')}
      busy={busy} onClose={close}>
      {action === 'trash' && <p className="library-action-detail">{t('library.trashDatabaseDetail')}</p>}
      {action === 'icon' && <fieldset className="library-icon-options" disabled={busy}>
        <EmojiPicker onClose={() => undefined} onSelect={(choice) => void icon(choice)}
          onRemove={selected.some((page) => !!page.icon) ? () => void icon('') : undefined} />
      </fieldset>}
      {error && <p className="library-feedback" role="alert">{error}</p>}
      {action === 'trash' && <div className="modal-actions">
        <button type="button" className="modal-btn" disabled={busy} onClick={close}>{t('common.cancel')}</button>
        <button type="button" className="modal-btn danger" data-library-bulk-confirm="" disabled={busy}
          onClick={() => void trash()}>{t('page.actions.trash')}</button>
      </div>}
    </LibraryActionDialog>}
  </>;
}
