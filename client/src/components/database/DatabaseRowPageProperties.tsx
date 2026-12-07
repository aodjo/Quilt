import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { databaseRowDescendants, structureLockedFor } from '../../../../worker/src/lib/database';
import { databaseButtonExecution } from '../../../../worker/src/lib/database-button';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import type { Comment, DbData, DbMutation, DbProperty, DbRow } from '../../lib/api';
import { changedPropertyPatch } from '../../lib/databaseCells';
import { onDatabaseRowPlacement } from '../../lib/databaseRowPlacement';
import { createDatabaseOption } from '../../lib/databaseView';
import { databaseButtonDestination } from './DatabaseButtonCell';
import { databaseButtonNavigationOptions } from './DatabaseButtonConfirmation';
import { RowProperties } from './RowProperties';
import { PropertyEditor } from './PropertyEditor';
import { RowChildPageLinks } from './RowChildPageLinks';
import { RowDependencyLinks } from './RowDependencyLinks';
import { RowHierarchyDialog } from './RowHierarchyDialog';
import { RowLayoutTabs } from './RowLayoutTabs';
import { RowCommentScope, RowPageDiscussion } from './RowComments';
import { SubItemRowLinks } from './SubItemRowLinks';
import { useDatabaseChoices } from './useDatabaseChoices';
import { useOpenRelatedDatabaseRow } from './useOpenRelatedDatabaseRow';
import { useDatabaseRowHistory } from './useDatabaseRowHistory';
import { DatabaseFormSubmissionProperties } from './DatabaseFormSubmissionProperties';
import type { DbFormSubmissionPage } from '../../../../worker/src/lib/database-types';

export function DatabaseRowPageProperties({
  databaseId,
  submissionCandidate,
  pageId,
  commentPageId,
  commentItems,
  showChildPages,
  readOnly,
  canComment,
  registerPendingChanges,
  beforeOpenRelatedPage,
  theme,
  children,
}: {
  databaseId: string | null;
  submissionCandidate?: boolean;
  pageId: string;
  commentPageId?: string;
  commentItems: Comment[];
  showChildPages: boolean;
  readOnly: boolean;
  canComment?: boolean;
  registerPendingChanges?: (hasPendingChanges: () => boolean) => void;
  beforeOpenRelatedPage?: () => Promise<boolean>;
  theme: 'light' | 'dark';
  children: ReactNode;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { user, pages, refreshPages } = useAppContext();
  const actorId = user?.id;
  const [snapshot, setSnapshot] = useState<{ id: string; data: DbData }>();
  const [submissionState, setSubmissionState] = useState<{ id: string; data: DbFormSubmissionPage }>();
  const submission = submissionCandidate && submissionState?.id === pageId ? submissionState.data : undefined;
  const [error, setError] = useState<{ id: string; message: string }>();
  const [changingParent, setChangingParent] = useState<string>();
  const [editingStatus, setEditingStatus] = useState<{ databaseId: string; pageId: string; property: DbProperty }>();
  const data = snapshot && snapshot.id === databaseId ? snapshot.data : null;
  const [workspaceId] = useState(api.getWorkspaceId);
  const choices = useDatabaseChoices(data, databaseId ? workspaceId : null);
  const queue = useRef(Promise.resolve());
  const pending = useRef(0);
  const currentDatabase = useRef(databaseId);
  const openRelatedRow = useOpenRelatedDatabaseRow(data, {
    sourceId: databaseId,
    workspaceId,
    enabled: !!actorId && !!databaseId,
    beforeOpen: async () => {
      await queue.current;
      return beforeOpenRelatedPage?.() ?? true;
    },
    onError: (message) => {
      if (message && databaseId) setError({ id: databaseId, message });
    },
  });
  useLayoutEffect(() => { currentDatabase.current = databaseId; }, [databaseId]);
  useEffect(() => {
    registerPendingChanges?.(() => pending.current > 0);
    return () => registerPendingChanges?.(() => false);
  }, [registerPendingChanges]);
  const accept = useCallback((sourceId: string, next: DbData) => {
    if (currentDatabase.current !== sourceId) return;
    setSnapshot((current) => current?.id === sourceId && current.data.revision > next.revision ? current : { id: sourceId, data: next });
  }, []);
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
  const body = <>
    {row && <RowPageDiscussion />}
    {row && showChildPages && <RowChildPageLinks pageId={pageId} />}
    {children}
  </>;

  useEffect(() => {
    if (!submissionCandidate) return;
    const controller = new AbortController();
    const refresh = () => void api.getDatabaseFormSubmission(pageId, controller.signal).then((data) => {
      if (!controller.signal.aborted) setSubmissionState({ id: pageId, data });
    }, (failure: unknown) => {
      if (!controller.signal.aborted && failure instanceof api.ApiError && [403, 404].includes(failure.status))
        setSubmissionState(undefined);
    });
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      controller.abort();
    };
  }, [pageId, submissionCandidate]);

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
        if (!controller.signal.aborted) accept(sourceId, next);
      } catch (cause) {
        if (
          !controller.signal.aborted &&
          cause instanceof api.ApiError &&
          [403, 404].includes(cause.status)
        )
          setSnapshot((current) => current?.id === sourceId ? undefined : current);
      } finally {
        loading = false;
      }
    };
    void refresh();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 2000);
    window.addEventListener('focus', refresh);
    const stopWatchingMoves = onDatabaseRowPlacement(workspaceId, sourceId, () => void refresh());
    return () => {
      controller.abort();
      clearInterval(interval);
      window.removeEventListener('focus', refresh);
      stopWatchingMoves();
    };
  }, [accept, databaseId, workspaceId]);

  const canEdit = !readOnly && (data?.permission === 'full' || data?.permission === 'edit');
  const sendMutation = (action: DbMutation) => {
    pending.current++;
    const result = queue.current.then(async () => {
      if (!databaseId || currentDatabase.current !== databaseId) throw new DOMException('Database changed', 'AbortError');
      const next = await api.mutateDatabase(databaseId, action, workspaceId);
      accept(databaseId, next);
      if (currentDatabase.current === databaseId) setError(undefined);
      return next;
    });
    queue.current = result.then(
      () => {},
      (cause) => {
        if (databaseId && currentDatabase.current === databaseId && action.type !== 'row.history')
          setError({ id: databaseId, message: cause instanceof Error ? cause.message : t('dbx.saveFailed') });
      },
    ).finally(() => { pending.current--; });
    return result;
  };
  const historyKey = canEdit && actorId && databaseId ? JSON.stringify([workspaceId, databaseId, actorId]) : undefined;
  const { record: mutate } = useDatabaseRowHistory(historyKey, sendMutation, { databaseId: databaseId ?? undefined, workspaceId, serializeWrites: false });

  if (submission) return withDiscussions(<>
    <DatabaseFormSubmissionProperties key={pageId} pageId={pageId} submission={submission} readOnly={readOnly}
      onSaved={(data) => setSubmissionState({ id: pageId, data })} />
    <RowPageDiscussion />
    {children}
  </>);

  if (!databaseId || !data || !row) {
    return withDiscussions(
      <RowLayoutTabs layout={undefined} theme={theme}>
        {body}
      </RowLayoutTabs>
    );
  }
  const canConfigure = canEdit && !structureLockedFor(data, actorId);
  const statusProperty = canConfigure && editingStatus?.databaseId === databaseId && editingStatus.pageId === pageId
    ? editingStatus.property : undefined;
  const canEditHierarchy = canEdit && !!data.subItemsEnabled;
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
      if (currentDatabase.current === databaseId) openRow(child);
    } catch {
      // The mutation queue shows the server error next to the properties.
    }
  };
  const renderProperties = (pinnedSlot: HTMLDivElement | null | undefined) => (
    <>
      {error?.id === databaseId && (
        <p className="qdb-row-error" role="alert">
          {error.message}
        </p>
      )}
      <RowProperties
        data={data}
        row={row}
        propertyCommentPageId={commentPageId}
        pinnedSlot={pinnedSlot}
        readOnly={!canEdit}
        choices={choices}
        onOpenRelatedPage={openRelatedRow}
        onUpdateRelationDisplay={canConfigure ? (id, databaseId, configuration) =>
          mutate({ type: 'property.relationDisplay', id, databaseId, ...configuration }) : undefined}
        onCreateRelationPage={canEdit ? async (rowId, propertyId, body) => {
          const created = await api.createDatabaseRelationPage(databaseId, rowId, propertyId, body, workspaceId);
          if (api.getWorkspaceId() === workspaceId) accept(databaseId, created.data);
        } : undefined}
        onRunButton={canEdit
          ? async (propertyId, expected, requestId, phase) => {
              const result = await mutate({ type: 'row.runButton', id: row.id, propertyId, expected, requestId, phase });
              const execution = databaseButtonExecution(expected, phase);
              if (expected.pageIcon && execution?.steps.includes('pageIcon'))
                void refreshPages().catch(() => {});
              const destination = databaseButtonDestination(result, expected, phase);
              if (currentDatabase.current === databaseId && destination?.kind === 'row' && destination.mode !== 'page') {
                const query = new URLSearchParams({ row: row.id, rowMode: destination.mode });
                navigate(`/${encodeURIComponent(databaseId)}?${query}`,
                  databaseButtonNavigationOptions(execution?.confirmation ? requestId : undefined));
              }
              return result;
            }
          : undefined}
        onChange={(propertyId, value) => {
          const write = mutate({ type: 'row.update', id: row.id, cells: { [propertyId]: value } });
          void write.catch(() => {});
          return write;
        }}
        onUpload={(files) =>
          Promise.all(files.map(async (file) => (await api.uploadFile(file)).url))
        }
        onCreateOption={
          canConfigure
            ? (property, name) => createDatabaseOption(mutate, property, name, t('dbx.saveFailed'))
            : undefined
        }
        onEditStatusProperty={canConfigure ? (property) => setEditingStatus({ databaseId, pageId, property }) : undefined}
        onChangeOptionColor={canConfigure
          ? (id, optionId, color) => mutate({ type: 'property.option.color', id, optionId, color })
          : undefined}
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
        onSetParent={canEditHierarchy ? () => setChangingParent(databaseId) : undefined}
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
      {canEditHierarchy && changingParent === databaseId && (
        <RowHierarchyDialog
          key={row.id}
          data={data}
          row={row}
          mode="parent"
          descendants={databaseRowDescendants(data.rows, row.id)}
          onSave={(parentRowId) => mutate({ type: 'row.reparent', id: row.id, parentRowId })}
          onClose={() => setChangingParent(undefined)}
        />
      )}
    </>
  );
  return withDiscussions(
    <>
      <RowLayoutTabs
        layout={data.rowLayoutTabs}
        theme={theme}
        rowContext={{ databaseId, rowId: row.id }}
        renderProperties={renderProperties}
      >
        {body}
      </RowLayoutTabs>
      {statusProperty && (
        <PropertyEditor
          data={data}
          property={statusProperty}
          databases={Object.values(pages)
            .filter((entry) => entry.type === 'database' && !entry.wrappedKey)
            .map((entry) => ({ id: entry.id, title: entry.title || t('common.untitled') }))}
          loadDatabase={api.fetchDatabase}
          onSave={async (property) => {
            await mutate({ type: 'property.update', id: property.id, patch: changedPropertyPatch(statusProperty, property) });
          }}
          onClose={() => setEditingStatus(undefined)}
        />
      )}
    </>
  );
}
