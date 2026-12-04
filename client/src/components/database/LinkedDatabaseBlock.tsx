import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Menu, SlidersHorizontal, Table2 } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { databaseRowDescendants, structureLockedFor } from '../../../../worker/src/lib/database';
import { useAppContext } from '../../App';
import { Breadcrumb } from '../Breadcrumb';
import { PageHeader } from '../PageHeader';
import * as api from '../../lib/api';
import type { DbRow, DbValue } from '../../lib/api';
import { createDatabaseOption, linkedDatabaseViewPath, seedNewRowStatus } from '../../lib/databaseView';
import { useI18n } from '../../i18n';
import { DatabaseNewRow } from './DatabaseNewRow';
import { DatabaseSurface } from './DatabaseSurface';
import { RowHierarchyDialog } from './RowHierarchyDialog';
import { ViewSettings } from './ViewSettings';
import { useDatabaseChoices } from './useDatabaseChoices';
import './linked-database.css';

type LinkedResult = Awaited<ReturnType<typeof api.fetchLinkedDatabaseView>>;

export function LinkedDatabasePage({ pageId, linkId, readOnly }: {
  pageId: string;
  linkId: string;
  readOnly: boolean;
}) {
  const { t } = useI18n();
  const { theme } = useAppContext();
  const [mobileNav, setMobileNav] = useState(false);
  const navButton = useRef<HTMLButtonElement>(null);
  const closeNavigation = () => {
    setMobileNav(false);
    navButton.current?.focus();
  };
  useEffect(() => {
    if (!mobileNav) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setMobileNav(false);
        navButton.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileNav]);
  return (
    <>
      <header className="document-topbar">
        <button
          ref={navButton}
          type="button"
          className="qdb-mobile-nav"
          aria-label={t('dbx.navigation')}
          aria-expanded={mobileNav}
          onClick={() => setMobileNav((open) => !open)}
        >
          <Menu size={18} aria-hidden="true" />
        </button>
        <div className="document-topbar-breadcrumb"><Breadcrumb pageId={pageId} inline /></div>
      </header>
      {mobileNav && (
        <button type="button" className="qdb-mobile-backdrop" aria-label={t('dbx.closeNavigation')} onClick={closeNavigation} />
      )}
      <section className="qdb-page" data-theme={theme}>
        <div className="qdb-page-heading"><PageHeader pageId={pageId} readOnly /></div>
        <LinkedDatabaseBlock linkId={linkId} expectedSourceId={pageId} readOnly={readOnly} />
      </section>
    </>
  );
}

export function LinkedDatabaseBlock({
  linkId,
  display,
  expectedSourceId,
  readOnly = false,
  live = true,
}: {
  linkId?: string;
  display?: 'page';
  expectedSourceId?: string;
  readOnly?: boolean;
  live?: boolean;
}) {
  const { t } = useI18n();
  const actorId = useAppContext().user?.id;
  const { hash } = useLocation();
  const navigate = useNavigate();
  const element = useRef<HTMLElement>(null);
  const workspaceId = useRef(api.getWorkspaceId());
  const scrolled = useRef(false);
  const [result, setResult] = useState<LinkedResult>();
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [settings, setSettings] = useState<LinkedResult>();
  const [hierarchyRowId, setHierarchyRowId] = useState<string>();
  const refresh = useRef<() => Promise<void>>(async () => {});
  const choices = useDatabaseChoices(display === 'page' ? null : result?.data ?? null, workspaceId.current);

  useEffect(() => {
    if (!linkId || !live) return;
    const controller = new AbortController();
    let request = 0;
    let retry: number | undefined;
    const firstLoad = Date.now();
    const load = async () => {
      window.clearTimeout(retry);
      const sequence = ++request;
      try {
        const next = await api.fetchLinkedDatabaseView(linkId, controller.signal);
        if (controller.signal.aborted || sequence !== request) return;
        if (expectedSourceId && next.sourceId !== expectedSourceId) {
          setResult(undefined);
          setFailed(true);
          return;
        }
        setResult((previous) =>
          !previous || next.data.revision >= previous.data.revision ? next : previous,
        );
        setFailed(false);
      } catch (cause) {
        if (controller.signal.aborted || sequence !== request) return;
        // The editor can render its insertion before the document write is acknowledged.
        if (
          cause instanceof api.ApiError &&
          cause.status === 404 &&
          Date.now() - firstLoad < 2400
        ) {
          retry = window.setTimeout(() => void load(), 450);
          return;
        }
        if (cause instanceof api.ApiError && [401, 403, 404].includes(cause.status))
          setResult(undefined);
        setFailed(true);
      }
    };
    refresh.current = load;
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 4500);
    window.addEventListener('focus', load);
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      window.clearInterval(timer);
      window.removeEventListener('focus', load);
    };
  }, [linkId, live, expectedSourceId]);

  useEffect(() => {
    if (!result || scrolled.current || hash !== `#linked-${linkId}`) return;
    scrolled.current = true;
    element.current?.scrollIntoView({ block: 'nearest' });
  }, [hash, linkId, result]);

  if (!live || !linkId || (!result && failed)) {
    return <p className="quilt-linked-database-unavailable">{t('dbx.link.unavailable')}</p>;
  }
  if (!result) return <p role="status">{t('common.loading')}</p>;

  const { data, sourceId } = result;
  if (display === 'page') {
    return (
      <section ref={element} data-database-page-link="" id={`linked-${linkId}`} contentEditable={false}>
        <Link className="quilt-database-page-link" to={linkedDatabaseViewPath(sourceId, linkId)}>
          <Table2 size={16} aria-hidden="true" />
          {data.title || t('sidebar.untitledDatabase')}
        </Link>
      </section>
    );
  }
  const canEdit = !readOnly && (data.permission === 'edit' || data.permission === 'full');
  const canEditHierarchy = canEdit && !!data.subItemsEnabled;
  const hierarchyRow = data.rows.find((row) => row.id === hierarchyRowId);
  const mutate = (action: api.DbMutation) =>
    api.mutateDatabase(sourceId, action, workspaceId.current);
  const update = async (row: DbRow, cells: Record<string, DbValue>) => {
    setError('');
    try {
      await mutate({ type: 'row.update', id: row.id, cells });
      await refresh.current();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      await refresh.current();
    }
  };
  const openRow = (row: DbRow) => navigate(`/${sourceId}?row=${encodeURIComponent(row.id)}`);
  const selectedView = data.views[0];
  const changeLinkedView = async (changes: Partial<typeof selectedView>) => {
    try {
      setError('');
      await api.updateLinkedDatabaseView(linkId, { ...selectedView, ...changes }, result.viewRevision);
      await refresh.current();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      await refresh.current();
    }
  };
  const reorderLinkedRow = (rowId: string, beforeId: string | null) => {
    const order = [...new Set([...(selectedView.rowOrder ?? []), ...data.rows.map(({ id }) => id)])]
      .filter((id) => id !== rowId);
    const index = beforeId ? order.indexOf(beforeId) : order.length;
    if (index < 0) return;
    order.splice(index, 0, rowId);
    void changeLinkedView({ rowOrder: order });
  };
  const addRow = async (
    cells: Record<string, DbValue> = {},
    mode: 'inline' | 'page' = 'inline',
    options?: { parentRowId?: string; templateId?: string | null },
  ) => {
    const stamp = new Date().toISOString();
    const templateId = options?.templateId === undefined
      ? selectedView.defaultTemplateId
      : options.templateId;
    const row: DbRow = {
      id: crypto.randomUUID(),
      cells: seedNewRowStatus(data, selectedView, cells, templateId),
      createdAt: stamp,
      updatedAt: stamp,
      ...(options?.parentRowId && { parentRowId: options.parentRowId }),
    };
    setError('');
    try {
      const next = await mutate({ type: 'row.add', row, templateId });
      const added = next.rows.find(({ id }) => id === row.id);
      if (added && mode === 'page') openRow(added);
      else await refresh.current();
      return added;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      await refresh.current();
      return undefined;
    }
  };

  return (
    <section
      ref={element}
      className="quilt-linked-database"
      id={`linked-${linkId}`}
      contentEditable={false}
    >
      <header className="quilt-linked-toolbar">
        <Table2 size={16} aria-hidden="true" />
        <strong>{selectedView.name}</strong>
        <Link to={`/${sourceId}`} aria-label={t('dbx.link.openSource')}>
          {data.title || t('sidebar.untitledDatabase')}
          <ArrowUpRight size={14} aria-hidden="true" />
        </Link>
        <input
          type="search"
          aria-label={t('dbx.searchRows')}
          placeholder={t('dbx.searchRows')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {!readOnly && result.canConfigure && (
          <button
            type="button"
            aria-label={t('dbx.viewSettings')}
            onClick={() => setSettings(result)}
          >
            <SlidersHorizontal size={16} aria-hidden="true" />
          </button>
        )}
        {canEdit && selectedView.type !== 'chart' && (
          <DatabaseNewRow
            data={data}
            view={selectedView}
            onCreate={(templateId) => void addRow({}, 'page', { templateId })}
          />
        )}
      </header>
      {(error || failed) && <p role="alert">{error || t('db.loadFailed')}</p>}
      <DatabaseSurface
        data={data}
        view={selectedView}
        query={query}
        readOnly={!canEdit}
        choices={choices}
        onOpenRow={openRow}
        onAdd={canEdit ? addRow : undefined}
        onAddSubItem={
          canEditHierarchy ? (row) => void addRow({}, 'page', { parentRowId: row.id }) : undefined
        }
        onSetParent={canEditHierarchy ? (row) => setHierarchyRowId(row.id) : undefined}
        onUpdate={
          canEdit ? (row, property, value) => void update(row, { [property.id]: value }) : undefined
        }
        onUpdateCells={canEdit ? (row, cells) => void update(row, cells) : undefined}
        onChangeGroups={
          !readOnly && result.canConfigure
            ? (axis, group) => void changeLinkedView(axis === 'group'
                ? { groupSettings: group }
                : { subGroupSettings: group })
            : undefined
        }
        onMoveBoardRow={
          !readOnly && result.canConfigure && !selectedView.sorts.length ? reorderLinkedRow : undefined
        }
        onDependencyChange={
          canEdit && data.dependencies
            ? async (predecessorId, id, enabled) => {
                await mutate({ type: 'row.dependency', id, predecessorId, enabled });
                await refresh.current();
              }
            : undefined
        }
        onCreateOption={
          canEdit && !structureLockedFor(data, actorId)
            ? (property, name) => createDatabaseOption(mutate, property, name, t('dbx.saveFailed'))
            : undefined
        }
        onUpload={
          canEdit
            ? (files) => Promise.all(files.map(async (file) => (await api.uploadFile(file)).url))
            : undefined
        }
      />
      {canEditHierarchy && hierarchyRow && (
        <RowHierarchyDialog
          key={hierarchyRow.id}
          data={data}
          row={hierarchyRow}
          mode="parent"
          descendants={databaseRowDescendants(data.rows, hierarchyRow.id)}
          onSave={async (parentRowId) => {
            await mutate({ type: 'row.reparent', id: hierarchyRow.id, parentRowId });
            await refresh.current();
          }}
          onClose={() => setHierarchyRowId(undefined)}
        />
      )}
      {settings && !readOnly && result.canConfigure && (
        <ViewSettings
          data={{ ...settings.data, relationOptions: { ...choices, ...settings.data.relationOptions } }}
          view={settings.data.views[0]}
          showRowOpenMode={false}
          showTemplateDefault={
            canEdit &&
            (!!settings.data.templates?.length || settings.data.views[0].defaultTemplateId !== undefined)
          }
          onConditionalColorsChange={async (operation, rules) => {
            const updated = await api.updateLinkedDatabaseColorRule(linkId, operation, settings.viewRevision);
            if (!updated.viewRevision) {
              const refreshed = await api.fetchLinkedDatabaseView(linkId);
              setSettings(refreshed);
              setResult(refreshed);
              return refreshed.data.views[0]?.conditionalColors ?? [];
            }
            const conditionalColors = updated.conditionalColors ?? rules;
            const withColors = (snapshot: LinkedResult): LinkedResult => ({
              ...snapshot,
              viewRevision: updated.viewRevision!,
              data: { ...snapshot.data, views: [{ ...snapshot.data.views[0]!, conditionalColors }] },
            });
            setSettings((current) => current?.viewRevision === settings.viewRevision ? withColors(current) : current);
            setResult((current) => current?.viewRevision === settings.viewRevision ? withColors(current) : current);
            void refresh.current();
            return conditionalColors;
          }}
          onSave={async (view) => {
            const layout = { ...view };
            delete layout.conditionalColors;
            await api.updateLinkedDatabaseView(linkId, layout, settings.viewRevision);
            await refresh.current();
          }}
          onClose={() => setSettings(undefined)}
        />
      )}
    </section>
  );
}
