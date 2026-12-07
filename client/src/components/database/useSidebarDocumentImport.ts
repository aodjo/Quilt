import { useRef, useState } from 'react';
import type { LibraryDatabaseDropPosition } from '../../../../worker/src/lib/library-move-types';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { notifyDatabaseRowPlacement } from '../../lib/databaseRowPlacement';
import { useOptionalWorkspaces } from '../../workspaces';
import type { DatabaseHistoryDirection } from '../../lib/databaseActionHistory';
import { useDatabaseActionHistory, useDatabaseHistoryScope } from './useDatabaseActionHistory';

export interface SidebarDocumentTarget {
  linked?: true;
  beforeMove: () => boolean | Promise<boolean>;
  rowTransferView?: { saved: api.DbView; hasLocalChanges: boolean };
}

export type SidebarDocumentPlacement = LibraryDatabaseDropPosition | { insideRowId: string };

export function useSidebarDocumentImport(databaseId: string | undefined, viewId: string, target?: SidebarDocumentTarget) {
  const workspace = useOptionalWorkspaces()?.active;
  const { refreshPages } = useAppContext();
  const { t } = useI18n();
  const history = useDatabaseActionHistory();
  const historyScope = useDatabaseHistoryScope();
  const refreshPlacement = (workspaceId: string, sourceId: string) => {
    notifyDatabaseRowPlacement(workspaceId, [sourceId]);
    void refreshPages().catch(() => undefined);
  };
  const inFlight = useRef(false);
  const scope = `${workspace?.id}:${databaseId}:${viewId}`;
  const [failure, setFailure] = useState<{ scope: string; message: string }>();
  const receive = !databaseId || !workspace || workspace.role === 'guest' || !target ? undefined :
    async (pageId: string, position: SidebarDocumentPlacement) => {
      if (inFlight.current || api.getWorkspaceId() !== workspace.id) return;
      inFlight.current = true;
      setFailure(undefined);
      try {
        await history.writeBarrier();
        if (!await target.beforeMove() || api.getWorkspaceId() !== workspace.id)
          throw new Error(t('page.actions.moveWaitForSave'));
        const write = (async () => {
          if ('insideRowId' in position) {
            const { pageId: parentId } = await api.databaseRowPage(databaseId, position.insideRowId, workspace.id);
            if (api.getWorkspaceId() !== workspace.id) throw new Error(t('page.actions.moveWaitForSave'));
            return api.moveLibraryPages(workspace.id, [pageId], { kind: 'page', pageId: parentId },
              undefined, { databaseId, rowId: position.insideRowId });
          }
          return api.moveLibraryPages(workspace.id, [pageId], { kind: 'database', databaseId },
            { ...position, viewId, linked: target.linked });
        })();
        history.trackWrite(write);
        const result = await write;
        if (api.getWorkspaceId() !== workspace.id) return;
        if ('insideRowId' in position && result.undoId) {
          const undoId = result.undoId;
          let version = 0;
          let pending: { direction: DatabaseHistoryDirection; requestId: string } | undefined;
          history.record(historyScope, {
            id: undoId,
            canApply: () => api.getWorkspaceId() === workspace.id,
            apply: async (direction) => {
              if (pending?.direction !== direction) pending = { direction, requestId: crypto.randomUUID() };
              const transition = await api.applyLibraryNestedMoveHistory(workspace.id,
                { undoId, direction, expectedVersion: version, requestId: pending.requestId });
              version = transition.version;
              pending = undefined;
              if (api.getWorkspaceId() === workspace.id) refreshPlacement(workspace.id, databaseId);
            },
          });
        } else if (result.rowImportHistory) {
          const imported = result.rowImportHistory;
          let version = imported.version;
          let requestId: string | undefined;
          history.record(historyScope, {
            id: `row-import:${imported.id}`,
            canApply: () => api.getWorkspaceId() === workspace.id,
            apply: async (direction) => {
              requestId ??= crypto.randomUUID();
              const response = await api.applyLibraryRowImportHistory(workspace.id, {
                id: imported.id, version, requestId, direction,
              });
              const receipt = response.rowImportHistory;
              if (receipt?.id !== imported.id || receipt.version !== version + 1)
                throw new Error(t('page.actions.moveFailed'));
              version = receipt.version;
              requestId = undefined;
              if (api.getWorkspaceId() === workspace.id) refreshPlacement(workspace.id, databaseId);
            },
          });
        }
        refreshPlacement(workspace.id, databaseId);
        return result;
      } catch (error) {
        setFailure({ scope, message: error instanceof Error ? error.message : t('page.actions.moveFailed') });
      } finally {
        inFlight.current = false;
      }
    };
  return { receive, error: failure?.scope === scope ? failure.message : undefined };
}
