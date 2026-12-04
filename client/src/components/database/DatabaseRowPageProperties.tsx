import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { databaseRowDescendants, structureLockedFor } from '../../../../worker/src/lib/database';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import type { Comment, DbData, DbMutation, DbRow } from '../../lib/api';
import { createDatabaseOption } from '../../lib/databaseView';
import { RowProperties } from './RowProperties';
import { RowDependencyLinks } from './RowDependencyLinks';
import { RowHierarchyDialog } from './RowHierarchyDialog';
import { RowLayoutTabs } from './RowLayoutTabs';
import { RowCommentScope, RowPageDiscussion } from './RowComments';
import { SubItemRowLinks } from './SubItemRowLinks';
import { useDatabaseChoices } from './useDatabaseChoices';

export function DatabaseRowPageProperties({
  databaseId,
  pageId,
  commentPageId,
  commentItems,
  readOnly,
  canComment,
  theme,
  children,
}: {
  databaseId: string | null;
  pageId: string;
  commentPageId?: string;
  commentItems: Comment[];
  readOnly: boolean;
  canComment?: boolean;
  theme: 'light' | 'dark';
  children: ReactNode;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const actorId = useAppContext().user?.id;
  const [data, setData] = useState<DbData | null>(null);
  const [error, setError] = useState('');
  const [changingParent, setChangingParent] = useState(false);
  const [workspaceId] = useState(api.getWorkspaceId);
  const choices = useDatabaseChoices(data, databaseId ? workspaceId : null);
  const queue = useRef(Promise.resolve());
  const row = data?.rows.find((entry) => entry.pageId === pageId);
  const withDiscussions = (content: ReactNode) => (
    <RowCommentScope
      pageId={commentPageId}
      items={commentItems}
      canComment={canComment}
      options={row ? data?.rowPageOptions : undefined}
      theme={theme}
    >
      {content}
    </RowCommentScope>
  );
  const body = <>{row && <RowPageDiscussion />}{children}</>;

  useEffect(() => {
    if (!databaseId) return;
    const sourceId = databaseId;
    const controller = new AbortController();
    let loading = false;
    const refresh = async () => {
      if (loading) return;
      loading = true;
      try {
        const next = await api.fetchDatabase(sourceId, controller.signal);
        if (!controller.signal.aborted)
          setData((current) => (current && current.revision > next.revision ? current : next));
      } catch (cause) {
        if (
          !controller.signal.aborted &&
          cause instanceof api.ApiError &&
          [403, 404].includes(cause.status)
        )
          setData(null);
      } finally {
        loading = false;
      }
    };
    void refresh();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 2000);
    window.addEventListener('focus', refresh);
    return () => {
      controller.abort();
      clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [databaseId]);

  if (!databaseId || !data || !row) {
    return withDiscussions(
      <RowLayoutTabs layout={undefined} theme={theme}>
        {body}
      </RowLayoutTabs>
    );
  }
  const canEdit = !readOnly && (data.permission === 'full' || data.permission === 'edit');
  const canConfigure = canEdit && !structureLockedFor(data, actorId);
  const canEditHierarchy = canEdit && !!data.subItemsEnabled;
  const mutate = (action: DbMutation) => {
    const result = queue.current.then(async () => {
      const next = await api.mutateDatabase(databaseId, action, workspaceId);
      setData((current) => (current && current.revision > next.revision ? current : next));
      setError('');
      return next;
    });
    queue.current = result.then(
      () => {},
      (cause) => setError(cause instanceof Error ? cause.message : t('dbx.saveFailed')),
    );
    return result;
  };
  const openRow = (target: DbRow) =>
    navigate(`/${databaseId}?row=${encodeURIComponent(target.id)}`);
  const addSubItem = async () => {
    const stamp = new Date().toISOString();
    const child: DbRow = {
      id: crypto.randomUUID(),
      cells: {},
      createdAt: stamp,
      updatedAt: stamp,
      parentRowId: row.id,
    };
    try {
      await mutate({ type: 'row.add', row: child });
      openRow(child);
    } catch {
      // The mutation queue shows the server error next to the properties.
    }
  };
  const renderProperties = (pinnedSlot: HTMLDivElement | null | undefined) => (
    <>
      {error && (
        <p className="qdb-row-error" role="alert">
          {error}
        </p>
      )}
      <RowProperties
        data={data}
        row={row}
        propertyCommentPageId={commentPageId}
        pinnedSlot={pinnedSlot}
        readOnly={!canEdit}
        choices={choices}
        onChange={(propertyId, value) =>
          void mutate({ type: 'row.update', id: row.id, cells: { [propertyId]: value } })
        }
        onUpload={(files) =>
          Promise.all(files.map(async (file) => (await api.uploadFile(file)).url))
        }
        onCreateOption={
          canConfigure
            ? (property, name) => createDatabaseOption(mutate, property, name, t('dbx.saveFailed'))
            : undefined
        }
        onDuplicateProperty={canConfigure
          ? (id) => mutate({ type: 'property.duplicate', id, newId: crypto.randomUUID() })
          : undefined}
        onVisibilityChange={
          canConfigure
            ? (propertyId, visibility) => mutate({ type: 'database.propertyVisibility', propertyId, visibility })
            : undefined
        }
        onMoveProperty={
          canConfigure
            ? (propertyId, targetId, position, scope) =>
                mutate({ type: 'database.rowProperty.move', propertyId, targetId, position, scope })
            : undefined
        }
        onPinProperty={
          canConfigure
            ? (propertyId, pinned) => mutate({ type: 'database.rowProperty.pin', propertyId, pinned })
            : undefined
        }
        onPropertySectionChange={
          canConfigure
            ? (operation) => mutate({ type: 'database.rowProperty.section', operation })
            : undefined
        }
        onPropertyPlacementChange={
          canConfigure
            ? (placement) => mutate({ type: 'database.rowProperty.placement', placement })
            : undefined
        }
        onRowPageOptionsChange={
          canConfigure
            ? (patch) => mutate({ type: 'database.rowPage.options', patch })
            : undefined
        }
        onRowPageWidthChange={
          canEdit
            ? (rowFullWidth) => mutate({ type: 'row.pageWidth', id: row.id, rowFullWidth })
            : undefined
        }
        onPropertyModuleChange={
          canConfigure
            ? (operation) => mutate({ type: 'database.rowProperty.module', operation })
            : undefined
        }
        onResetRowLayout={canConfigure ? () => mutate({ type: 'database.rowLayout.reset' }) : undefined}
      />
      <SubItemRowLinks
        data={data}
        row={row}
        onOpen={openRow}
        onAdd={canEditHierarchy ? () => void addSubItem() : undefined}
        onSetParent={canEditHierarchy ? () => setChangingParent(true) : undefined}
      />
      <RowDependencyLinks
        data={data}
        row={row}
        onOpen={openRow}
        onChange={
          canEdit
            ? (predecessorId, id, enabled) => mutate({ type: 'row.dependency', id, predecessorId, enabled })
            : undefined
        }
      />
      {canEditHierarchy && changingParent && (
        <RowHierarchyDialog
          key={row.id}
          data={data}
          row={row}
          mode="parent"
          descendants={databaseRowDescendants(data.rows, row.id)}
          onSave={(parentRowId) => mutate({ type: 'row.reparent', id: row.id, parentRowId })}
          onClose={() => setChangingParent(false)}
        />
      )}
    </>
  );
  return withDiscussions(
    <RowLayoutTabs
      layout={data.rowLayoutTabs}
      theme={theme}
      rowContext={{ databaseId, rowId: row.id }}
      renderProperties={renderProperties}
    >
      {body}
    </RowLayoutTabs>
  );
}
