import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { DatabaseRowMovePropertyLoss } from '../../../../worker/src/lib/database-row-move-types';
import type { LibraryMoveDestination } from '../../../../worker/src/lib/library-move-types';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { useWorkspaces } from '../../workspaces';
import { LibraryActionDialog, PageMoveDialog } from '../PageMoveDialog';
import type { DatabaseRowSidebarTarget } from '../../lib/databaseRowSidebarDrag';
import { useWorkspaceCopyCompletion } from '../WorkspaceCopyCompletion';
import { useDatabaseRowMoveNotice } from './DatabaseRowMoveNotice';
import { useDatabaseActionHistory } from './useDatabaseActionHistory';

export type DatabaseRowMoveItem = { rowId?: string; pageId?: string; ownerId: string | null };

export function canMoveDatabaseRow(row: api.DbRow, pages: Record<string, api.Page>, sourceId: string,
  permission: api.DbData['permission']) {
  const source = pages[sourceId];
  const page = row.pageId ? pages[row.pageId] : undefined;
  return !source?.archived && !source?.wrappedKey && !page?.archived && !page?.wrappedKey &&
    (page?.permission ?? permission) === 'full';
}

export function databaseRowMoveItem({ id, pageId }: api.DbRow, pages: Record<string, api.Page>, sourceId: string): DatabaseRowMoveItem {
  return { rowId: id, pageId, ownerId: (pageId ? pages[pageId]?.ownerId : undefined) ?? pages[sourceId]?.ownerId ?? null };
}

function moveLoss(cause: unknown): DatabaseRowMovePropertyLoss | undefined {
  if (!(cause instanceof api.ApiError) || cause.status !== 409) return;
  const details = cause.details as Partial<DatabaseRowMovePropertyLoss> | undefined;
  if (details?.code !== 'propertyLoss' || typeof details.confirmation !== 'string' ||
      !Array.isArray(details.properties) || !details.properties.every((value) => typeof value === 'string')) return;
  const structure = details.structure;
  if (structure && (!Number.isSafeInteger(structure.hierarchy) || structure.hierarchy < 0 ||
      !Number.isSafeInteger(structure.dependencies) || structure.dependencies < 0)) return;
  if (details.properties.length || structure?.hierarchy || structure?.dependencies) return details as DatabaseRowMovePropertyLoss;
}

export function DatabaseRowMoveDialog({ databaseId, items, beforeMove, onClose, onMoved, openCopyOf, sidebarTarget }: {
  databaseId: string;
  items: DatabaseRowMoveItem[];
  beforeMove: () => boolean | Promise<boolean>;
  onClose: () => void;
  onMoved: (result: api.DatabaseRowMoveResult) => void;
  openCopyOf?: string;
  sidebarTarget?: DatabaseRowSidebarTarget;
}) {
  const { t, locale } = useI18n();
  const { active: workspace } = useWorkspaces();
  const announce = useDatabaseRowMoveNotice();
  const history = useDatabaseActionHistory();
  const completeWorkspaceCopy = useWorkspaceCopyCompletion();
  const [workspaceId] = useState(api.getWorkspaceId);
  const submitting = useRef(false);
  const startedSidebarMove = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loss, setLoss] = useState<{ destination: LibraryMoveDestination; result: DatabaseRowMovePropertyLoss }>();

  const move = async (destination: LibraryMoveDestination) => {
    if (submitting.current || api.getWorkspaceId() !== workspaceId) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    let result: api.DatabaseRowMoveResult | undefined;
    try {
      await history.writeBarrier();
      if (!await beforeMove() || (await sidebarTarget?.beforeMove?.()) === false)
        throw new Error(t('page.actions.moveWaitForSave'));
      const source = items.some(({ rowId }) => !rowId) ? await api.fetchDatabase(databaseId, undefined, workspace.id) : undefined;
      const rowIds = items.map(({ rowId, pageId }) => rowId ?? source?.rows.find((row) => row.pageId === pageId)?.id);
      if (!rowIds.every((id): id is string => !!id)) throw new Error(t('dbx.row.moveChanged'));
      if (api.getWorkspaceId() !== workspaceId) return;
      const confirmation = loss && JSON.stringify(loss.destination) === JSON.stringify(destination) ? loss.result.confirmation : undefined;
      const write = api.moveDatabaseRows(databaseId, rowIds, destination, workspace.id, confirmation, sidebarTarget && {
        insertAtStart: destination.kind === 'database' && !sidebarTarget.placement ? true : undefined,
        sibling: sidebarTarget.sibling,
        placement: sidebarTarget.placement,
      });
      history.trackWrite(write);
      result = await write;
    } catch (cause) {
      const warning = moveLoss(cause);
      if (warning) setLoss({ destination, result: warning });
      else {
        setLoss(undefined);
        setError(cause instanceof Error ? cause.message : t('page.actions.moveFailed'));
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
    if (result && api.getWorkspaceId() === workspaceId) {
      announce({ sourceId: databaseId, targetId: destination.kind === 'database' ? destination.databaseId : undefined, result });
      onMoved(result);
      sidebarTarget?.onMoved?.(result);
    }
  };
  const moveFromSidebar = useEffectEvent(() => {
    if (!sidebarTarget || startedSidebarMove.current) return;
    startedSidebarMove.current = true;
    void move(sidebarTarget.destination);
  });
  useEffect(() => { moveFromSidebar(); }, [sidebarTarget]);

  const warning = loss?.result;
  const message = warning ? [
    warning.properties.length ? t('dbx.row.movePropertyLoss', {
      properties: new Intl.ListFormat(locale).format(warning.properties),
    }) : '',
    warning.structure?.hierarchy ? t('dbx.row.moveHierarchyLoss', { count: warning.structure.hierarchy }) : '',
    warning.structure?.dependencies ? t('dbx.row.moveDependencyLoss', { count: warning.structure.dependencies }) : '',
    t('dbx.row.moveConfirmLoss'),
  ].filter(Boolean).join(' ') : '';
  const selectedRowIds = items.map(({ rowId }) => rowId);
  const sourceRows = selectedRowIds.length > 0 && selectedRowIds.every((id): id is string => !!id)
    ? { databaseId, rowIds: selectedRowIds } : undefined;
  const canCopy = !!sourceRows || (items.length > 0 && items.every(({ pageId }) => !!pageId));
  const openCopiedSource = sourceRows ? items.find(({ pageId }) => pageId && pageId === openCopyOf)?.rowId : openCopyOf;

  if (sidebarTarget) {
    if (!warning && !error) return null;
    return <LibraryActionDialog title={t('library.move')} busy={busy} onClose={onClose}>
      <p className="library-action-detail">{sidebarTarget.title}</p>
      {warning && <p className="library-feedback" role="alert" data-row-move-confirmation="">{message}</p>}
      {error && <p className="library-feedback" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" autoFocus className="modal-btn" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="modal-btn primary" data-library-bulk-confirm="" disabled={busy}
          onClick={() => void move(sidebarTarget.destination)}>{t('library.move')}</button>
      </div>
    </LibraryActionDialog>;
  }
  return <PageMoveDialog selected={items.map(({ pageId, ownerId }) => ({
    id: pageId ?? '', parentId: databaseId, ownerId, type: 'doc',
  }))} busy={busy} error={error} sourceDatabaseId={databaseId}
    workspaceCopy={canCopy ? {
      sourceRows,
      beforeCopy: async () => { await history.writeBarrier(); return beforeMove(); },
      onCopied: (result, target) => { onClose(); completeWorkspaceCopy(result, target, openCopiedSource); },
    } : undefined}
    confirmation={loss && { destination: loss.destination, message }} onClose={onClose} onMove={(destination) => void move(destination)} />;
}
