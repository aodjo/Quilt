import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FileText, House, Table2, Users, X } from 'lucide-react';
import type { LibraryMoveDestination } from '../../../worker/src/lib/library-move-types';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import type { Page } from '../lib/api';
import { normalizeSearch } from '../lib/searchText';

interface Destination { value: LibraryMoveDestination; title: string; detail?: string }
type MovePage = Pick<Page, 'id' | 'type' | 'ownerId' | 'parentId'>;

export function pageMoveAncestors(page: Pick<Page, 'id' | 'parentId'>, pages: Record<string, Page>) {
  const parents: Page[] = [];
  const visited = new Set([page.id]);
  let id = page.parentId;
  while (id && !visited.has(id)) {
    visited.add(id);
    const parent = pages[id];
    if (!parent) break;
    parents.push(parent);
    id = parent.parentId;
  }
  return parents;
}

export function LibraryActionDialog({ title, busy, onClose, children }: {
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

const destinationIcons = { private: House, teamspace: Users, page: FileText, database: Table2 };

export function PageMoveDialog({ selected, busy, error, sourceDatabaseId, confirmation, onClose, onMove }: {
  selected: MovePage[]; busy: boolean; error: string; sourceDatabaseId?: string;
  confirmation?: { destination: LibraryMoveDestination; message: string };
  onClose: () => void; onMove: (destination: LibraryMoveDestination) => void;
}) {
  const { pages, teams, user } = useAppContext();
  const { t, locale } = useI18n();
  const [query, setQuery] = useState('');
  const [chosenKey, setChosenKey] = useState('');
  const selectedIds = new Set(selected.map(({ id }) => id));
  const databaseAvailable = selected.length > 0 && selected.every((page) => page.type === 'doc' ||
    pageMoveAncestors(page, pages).some(({ id }) => selectedIds.has(id)));
  const teamNames = new Map(teams.map((team) => [team.id, team.isDefault ? t('workspace.sharedPages') : team.name]));
  const pageTitle = (page: Page) => page.wrappedKey ? t('workspace.content.protectedPage') :
    page.title || t(page.type === 'database' ? 'sidebar.untitledDatabase' : 'common.untitled');
  const choices: Destination[] = [];
  if (user && selected.every(({ ownerId }) => ownerId === user.id))
    choices.push({ title: t('library.private'), value: { kind: 'private' } });
  for (const [teamId, title] of teamNames) choices.push({ title, value: { kind: 'teamspace', teamId } });

  const candidates = Object.values(pages).filter((page) => !page.archived && !page.wrappedKey &&
    (page.permission === 'full' || page.permission === 'edit') && page.id !== sourceDatabaseId && !selectedIds.has(page.id) &&
    (!page.parentId || pages[page.parentId]?.type !== 'database') && (page.type !== 'database' || databaseAvailable) &&
    (page.scope === 'personal' ? page.ownerId === user?.id : !!page.teamId && teamNames.has(page.teamId)));
  for (const page of candidates.sort((first, second) => pageTitle(first).localeCompare(pageTitle(second), locale))) {
    const parents = pageMoveAncestors(page, pages);
    if (parents.some(({ id }) => selectedIds.has(id))) continue;
    const team = page.teamId ? teamNames.get(page.teamId) : undefined;
    const detail = [team, ...parents.reverse().map(pageTitle)].filter(Boolean).join(' / ');
    const value: LibraryMoveDestination = page.type === 'database' ? { kind: 'database', databaseId: page.id } :
      { kind: 'page', pageId: page.id };
    choices.push({ title: pageTitle(page), detail, value });
  }

  const terms = normalizeSearch(query).split(' ').filter(Boolean);
  const filtered = choices.filter(({ title, detail }) => {
    const text = normalizeSearch(`${title} ${detail || ''}`);
    return terms.every((term) => text.includes(term));
  });
  const destination = choices.find(({ value }) => JSON.stringify(value) === chosenKey)?.value;
  const sourceDatabase = sourceDatabaseId ? pages[sourceDatabaseId] : undefined;
  const sourceCanAcceptItems = !sourceDatabase || (sourceDatabase.scope === 'personal' ? sourceDatabase.ownerId === user?.id :
    !!sourceDatabase.teamId && teamNames.has(sourceDatabase.teamId));
  const undoUnavailable = !!sourceDatabaseId && (destination?.kind === 'private' || !sourceCanAcceptItems);
  const warning = destination && confirmation && chosenKey === JSON.stringify(confirmation.destination)
    ? confirmation.message : undefined;

  return <LibraryActionDialog title={t('library.move')} busy={busy} onClose={onClose}>
    <form onSubmit={(event) => { event.preventDefault(); if (!busy && destination) onMove(destination); }}>
      <input type="search" autoFocus className="settings-input library-move-search" data-library-move-search=""
        aria-label={t('library.findDestination')} placeholder={t('library.findDestination')} value={query}
        onChange={(event) => setQuery(event.currentTarget.value)} />
      <fieldset className="library-move-options" disabled={busy} aria-label={t('library.moveDestination')}>
        {filtered.map(({ title, detail, value }) => {
          const key = JSON.stringify(value);
          const Icon = destinationIcons[value.kind];
          return <label key={key}><input type="radio" name="library-move-target" checked={chosenKey === key}
            data-library-move-team={value.kind === 'teamspace' ? value.teamId : undefined}
            data-library-move-page={value.kind === 'page' ? value.pageId : undefined}
            data-library-move-database={value.kind === 'database' ? value.databaseId : undefined}
            data-library-move-private={value.kind === 'private' ? '' : undefined} onChange={() => setChosenKey(key)} />
            <Icon size={16} aria-hidden="true" /><span>{title}{detail && <small>{detail}</small>}</span></label>;
        })}
        {!filtered.length && <p>{t('search.noResults')}</p>}
      </fieldset>
      {destination && <p className="library-action-detail">
        {t(destination.kind === 'private' ? 'library.privateAccess' : 'library.moveAccess')}
        {undoUnavailable && ` ${t('dbx.row.moveUndoUnavailable')}`}
      </p>}
      {warning && <p className="library-feedback" role="alert" data-row-move-confirmation="">{warning}</p>}
      {error && <p className="library-feedback" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="modal-btn" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        <button type="submit" className="modal-btn primary" data-library-bulk-confirm="" disabled={busy || !destination}>
          {t('library.move')}
        </button>
      </div>
    </form>
  </LibraryActionDialog>;
}
