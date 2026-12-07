import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FileText, House, Table2, Users, X } from 'lucide-react';
import type { LibraryMoveDestination } from '../../../worker/src/lib/library-move-types';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import type { Page, Team, TreeNode, Workspace } from '../lib/api';
import { normalizeSearch } from '../lib/searchText';
import { useOptionalWorkspaces } from '../workspaces';

interface Destination { value: LibraryMoveDestination; title: string; detail?: string }
type MovePage = Pick<Page, 'id' | 'type' | 'ownerId' | 'parentId'>;
export interface WorkspaceCopyAction {
  sourceRows?: { databaseId: string; rowIds: string[] };
  beforeCopy?: () => boolean | Promise<boolean>;
  onCopied: (result: api.WorkspaceCopyResult, workspace: Workspace) => void;
}

export function WorkspaceMoveSelect({ value, disabled, onChange }: {
  value: string; disabled?: boolean; onChange: (workspaceId: string) => void;
}) {
  const { t } = useI18n();
  const context = useOptionalWorkspaces();
  if (!context || context.active.role === 'guest') return null;
  const workspaces = context.workspaces.filter(({ role }) => role !== 'guest');
  if (workspaces.length < 2) return null;
  return <label className="workspace-copy-picker">
    <span>{t('workspace.copy.workspace')}</span>
    <select className="settings-input" data-library-move-workspace="" value={value} disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value)}>
      {workspaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select>
  </label>;
}

function useCopyDestinations(workspaceId?: string) {
  const [result, setResult] = useState<{ workspaceId: string; pages: Record<string, Page>; teams: Team[]; failed?: true }>();
  useEffect(() => {
    if (!workspaceId) return;
    const controller = new AbortController();
    void api.fetchPages({ workspaceId, signal: controller.signal }).then(({ tree, teams }) => {
      if (controller.signal.aborted) return;
      const pages: Record<string, Page> = {};
      const add = (nodes: TreeNode[]) => {
        for (const { children, ...page } of nodes) {
          pages[page.id] = page;
          add(children);
        }
      };
      add(tree.personal);
      add(tree.shared ?? []);
      for (const team of Object.values(tree.teams)) add(team);
      setResult({ workspaceId, pages, teams });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ workspaceId, pages: {}, teams: [], failed: true });
    });
    return () => controller.abort();
  }, [workspaceId]);
  return result && result.workspaceId === workspaceId ? result : undefined;
}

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

export function PageMoveDialog({ selected, busy, error, sourceDatabaseId, confirmation, workspaceCopy,
  initialWorkspaceId, onReturnWorkspace, onClose, onMove }: {
  selected: MovePage[]; busy: boolean; error: string; sourceDatabaseId?: string;
  confirmation?: { destination: LibraryMoveDestination; message: string };
  workspaceCopy?: WorkspaceCopyAction;
  initialWorkspaceId?: string;
  onReturnWorkspace?: () => void;
  onClose: () => void; onMove?: (destination: LibraryMoveDestination) => void;
}) {
  const { pages, teams, user } = useAppContext();
  const { t, locale } = useI18n();
  const workspaces = useOptionalWorkspaces();
  const sourceWorkspaceId = workspaces?.active.id;
  const [workspaceId, setWorkspaceId] = useState(initialWorkspaceId ?? sourceWorkspaceId);
  const choosingCopy = !!workspaceCopy && !!workspaceId && workspaceId !== sourceWorkspaceId;
  const targetWorkspace = choosingCopy ?
    workspaces?.workspaces.find(({ id, role }) => id === workspaceId && role !== 'guest') : undefined;
  const copyDestinations = useCopyDestinations(targetWorkspace?.id);
  const targetPages = choosingCopy ? copyDestinations?.pages ?? {} : pages;
  const targetTeams = choosingCopy ? copyDestinations?.teams ?? [] : teams;
  const [query, setQuery] = useState('');
  const [chosenKey, setChosenKey] = useState('');
  const [confirmCopy, setConfirmCopy] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState('');
  const attempt = useRef<{ selection: string; requestId: string }>(null);
  const copying = useRef(false);
  const locked = busy || copyBusy;
  const selectedIds = new Set(selected.map(({ id }) => id));
  const databaseAvailable = selected.length > 0 && selected.every((page) => page.type === 'doc' ||
    (!choosingCopy && pageMoveAncestors(page, pages).some(({ id }) => selectedIds.has(id))));
  const teamNames = new Map(targetTeams.map((team) => [team.id, team.isDefault ? t('workspace.sharedPages') : team.name]));
  const pageTitle = (page: Page) => page.wrappedKey ? t('workspace.content.protectedPage') :
    page.title || t(page.type === 'database' ? 'sidebar.untitledDatabase' : 'common.untitled');
  const choices: Destination[] = [];
  if ((copyDestinations && !copyDestinations.failed) || (!choosingCopy && user && selected.every(({ ownerId }) => ownerId === user.id)))
    choices.push({ title: t('library.private'), value: { kind: 'private' } });
  for (const [teamId, title] of teamNames) choices.push({ title, value: { kind: 'teamspace', teamId } });

  const candidates = Object.values(targetPages).filter((page) => !page.archived && !page.wrappedKey &&
    (page.permission === 'full' || page.permission === 'edit') && page.id !== sourceDatabaseId && !selectedIds.has(page.id) &&
    (!page.parentId || targetPages[page.parentId]?.type !== 'database' ||
      (!!sourceDatabaseId && !choosingCopy && page.rowMoveDestination === 'ownedSource')) &&
    (page.type !== 'database' || (databaseAvailable && page.rowMoveDestination !== 'retiredPrimary')) &&
    (page.scope === 'personal' ? page.ownerId === user?.id : !!page.teamId && teamNames.has(page.teamId)));
  for (const page of candidates.sort((first, second) => pageTitle(first).localeCompare(pageTitle(second), locale))) {
    const parents = pageMoveAncestors(page, targetPages);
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
  const warning = !choosingCopy && destination && confirmation && chosenKey === JSON.stringify(confirmation.destination)
    ? confirmation.message : undefined;
  const copy = async () => {
    if (!destination || !workspaceCopy || !sourceWorkspaceId || !targetWorkspace || copying.current) return;
    const { sourceRows } = workspaceCopy;
    const ids = sourceRows?.rowIds ?? selected.map(({ id }) => id);
    const selection = JSON.stringify([sourceRows?.databaseId, ids, targetWorkspace.id, destination]);
    if (attempt.current?.selection !== selection) attempt.current = { selection, requestId: crypto.randomUUID() };
    const { requestId } = attempt.current;
    copying.current = true;
    setCopyBusy(true);
    setCopyError('');
    try {
      if (workspaceCopy.beforeCopy && !await workspaceCopy.beforeCopy()) throw new Error(t('workspace.copy.waitForSave'));
      if (api.getWorkspaceId() !== sourceWorkspaceId) throw new Error(t('workspace.copy.failed'));
      const result = await api.duplicateWorkspacePages(sourceWorkspaceId, {
        ids, targetWorkspaceId: targetWorkspace.id, destination, requestId,
        ...(sourceRows && { sourceDatabaseId: sourceRows.databaseId }),
      });
      if (api.getWorkspaceId() === sourceWorkspaceId) workspaceCopy.onCopied(result, targetWorkspace);
    } catch (cause) {
      setCopyError(cause instanceof Error && cause.message ? cause.message : t('workspace.copy.failed'));
    } finally {
      copying.current = false;
      setCopyBusy(false);
    }
  };
  const closeConfirmation = () => { setConfirmCopy(false); setCopyError(''); };

  if (confirmCopy && targetWorkspace) return <LibraryActionDialog title={t('workspace.copy.confirmTitle')} busy={locked}
    onClose={closeConfirmation}>
    <p className="library-action-detail">{t('workspace.copy.confirmBody', { name: targetWorkspace.name })}</p>
    {copyError && <p className="library-feedback" role="alert">{copyError}</p>}
    <div className="modal-actions">
      <button type="button" autoFocus className="modal-btn" disabled={locked} onClick={closeConfirmation}>{t('common.cancel')}</button>
      <button type="button" className="modal-btn primary" disabled={locked} data-workspace-copy-confirm="" onClick={() => void copy()}>
        {t(copyBusy ? 'workspace.copy.pending' : 'workspace.copy.confirm')}
      </button>
    </div>
  </LibraryActionDialog>;

  return <LibraryActionDialog title={t('library.move')} busy={locked} onClose={onClose}>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (locked || !destination) return;
      if (!choosingCopy) onMove?.(destination);
      else if (targetWorkspace) setConfirmCopy(true);
    }}>
      <input type="search" autoFocus className="settings-input library-move-search" data-library-move-search=""
        aria-label={t('library.findDestination')} placeholder={t('library.findDestination')} value={query}
        onChange={(event) => setQuery(event.currentTarget.value)} />
      <fieldset className="library-move-options" disabled={locked} aria-label={t('library.moveDestination')}>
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
        {targetWorkspace && !copyDestinations && <p role="status">{t('common.loading')}</p>}
        {choosingCopy && (!targetWorkspace || copyDestinations?.failed) && <p role="alert">{t('workspace.copy.destinationsFailed')}</p>}
        {!filtered.length && (!choosingCopy || (copyDestinations && !copyDestinations.failed)) && <p>{t('search.noResults')}</p>}
      </fieldset>
      {!choosingCopy && destination && <p className="library-action-detail">
        {t(destination.kind === 'private' ? 'library.privateAccess' : 'library.moveAccess')}
        {undoUnavailable && ` ${t('dbx.row.moveUndoUnavailable')}`}
      </p>}
      {warning && <p className="library-feedback" role="alert" data-row-move-confirmation="">{warning}</p>}
      {!choosingCopy && error && <p className="library-feedback" role="alert">{error}</p>}
      {workspaceCopy && sourceWorkspaceId && <WorkspaceMoveSelect value={workspaceId ?? sourceWorkspaceId} disabled={locked}
        onChange={(id) => {
          if (id === sourceWorkspaceId && onReturnWorkspace) { onReturnWorkspace(); return; }
          setWorkspaceId(id);
          setQuery('');
          setChosenKey('');
          setCopyError('');
        }} />}
      <div className="modal-actions">
        <button type="button" className="modal-btn" disabled={locked} onClick={onClose}>{t('common.cancel')}</button>
        <button type="submit" className="modal-btn primary" data-library-bulk-confirm=""
          disabled={locked || !destination || (!targetWorkspace && !onMove)}>
          {t('library.move')}
        </button>
      </div>
    </form>
  </LibraryActionDialog>;
}
