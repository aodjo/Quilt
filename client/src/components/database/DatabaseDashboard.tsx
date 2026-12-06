import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { rowOpenMode } from '../../lib/databaseView';
import { canUseDashboardView } from '../../../../worker/src/lib/database-dashboard';
import { DASHBOARD_ROW_WIDGET_LIMIT, DASHBOARD_WIDGET_LIMIT,
  type DbDashboardRow, type DbDashboardWidget } from '../../../../worker/src/lib/database-types';
import { DatabaseSurface } from './DatabaseSurface';
import { RowDetail } from './RowDetail';
import './database-dashboard.css';

type WidgetView = Pick<api.DbView, 'id' | 'name' | 'type'>;
type WidgetPickerTarget = { rowId?: string; widget?: DbDashboardWidget };
type LocatedRow = (row: api.DbRow, view: api.DbView) => void;
type UpdateCell = (row: api.DbRow, property: api.DbProperty, value: api.DbValue) => void;
const noRows: DbDashboardRow[] = [];

function WidgetPicker({ target, databaseId, data, onSelect, onCancel }: {
  target: WidgetPickerTarget;
  databaseId: string;
  data: api.DbData;
  onSelect: (sourceId: string | undefined, viewId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const { pages } = useAppContext();
  const [sourceId, setSourceId] = useState(target.widget?.sourceId ?? databaseId);
  const [savedView, setSavedView] = useState(target.widget?.viewId ?? '');
  const [remote, setRemote] = useState<{ id: string; views: WidgetView[] }>();
  const host = pages[databaseId];
  const sources = Object.values(pages).filter((page) => page.type === 'database' && page.id !== databaseId &&
    !page.archived && (page.workspaceId ?? null) === (host?.workspaceId ?? null));
  useEffect(() => {
    if (sourceId === databaseId) return;
    const request = new AbortController();
    void api.fetchDatabaseViewIndex(sourceId, request.signal).then(({ views }) => {
      if (!request.signal.aborted) setRemote({ id: sourceId, views });
    }).catch(() => { if (!request.signal.aborted) setRemote({ id: sourceId, views: [] }); });
    return () => request.abort();
  }, [sourceId, databaseId]);
  const viewOptions = (sourceId === databaseId ? data.views : remote?.id === sourceId ? remote.views : [])
    .filter(({ type }) => canUseDashboardView(type));
  const selected = viewOptions.some(({ id }) => id === savedView) ? savedView : viewOptions[0]?.id ?? '';
  return <form className="qdb-dashboard-picker" onSubmit={(event) => {
    event.preventDefault();
    if (selected) onSelect(sourceId === databaseId ? undefined : sourceId, selected);
  }}>
    <label>{t('dbx.dashboard.source')}
      <select value={sourceId} onChange={(event) => { setSourceId(event.target.value); setSavedView(''); }}>
        <option value={databaseId}>{data.title || t('common.untitled')}</option>
        {sources.map((item) => <option key={item.id} value={item.id}>{item.title || t('common.untitled')}</option>)}
      </select>
    </label>
    <label>{t('dbx.dashboard.widgetView')}
      <select value={selected} onChange={(event) => setSavedView(event.target.value)} disabled={!viewOptions.length}>
        {!viewOptions.length && <option value="">{t('dbx.dashboard.noViews')}</option>}
        {viewOptions.map((view) => <option key={view.id} value={view.id}>{view.name}</option>)}
      </select>
    </label>
    <button type="submit" disabled={!selected}>{t(target.widget ? 'dbx.save' : 'dbx.dashboard.addWidget')}</button>
    <button type="button" onClick={onCancel}>{t('common.cancel')}</button>
  </form>;
}

function DashboardWidget({ widget, data, databaseId, query, readOnly, canLoadSource, onOpen, onUpdate, controls }: {
  widget: DbDashboardWidget;
  data: api.DbData;
  databaseId?: string;
  query?: string;
  readOnly: boolean;
  canLoadSource: boolean;
  onOpen?: LocatedRow;
  onUpdate?: UpdateCell;
  controls?: ReactNode;
}) {
  const { t } = useI18n(), { theme, refreshPages } = useAppContext();
  const navigate = useNavigate();
  const [remote, setRemote] = useState<{ sourceId: string; data?: api.DbData }>();
  const [peekId, setPeekId] = useState<string>();
  const [error, setError] = useState('');
  const isLocal = !widget.sourceId || widget.sourceId === databaseId;
  const sourceId = widget.sourceId ?? databaseId;
  const source = isLocal ? data : remote?.sourceId === sourceId ? remote?.data : undefined;
  const view = source?.views.find(({ id, type }) => id === widget.viewId && canUseDashboardView(type));
  const remoteLoading = !isLocal && canLoadSource && remote?.sourceId !== sourceId;
  const peekRow = source?.rows.find(({ id }) => id === peekId);
  const canUpdate = !readOnly && (isLocal ? !!onUpdate : source?.permission === 'full' || source?.permission === 'edit');
  useEffect(() => {
    if (isLocal || !sourceId || !canLoadSource) return;
    const request = new AbortController();
    void api.fetchDatabase(sourceId, request.signal).then((data) => {
      if (!request.signal.aborted) setRemote({ sourceId, data });
    }).catch(() => { if (!request.signal.aborted) setRemote({ sourceId }); });
    return () => request.abort();
  }, [isLocal, sourceId, canLoadSource]);

  const open = async (row: api.DbRow) => {
    if (!view) return;
    if (isLocal && onOpen) return onOpen(row, view);
    if (!sourceId || !canLoadSource) return;
    setError('');
    try {
      if (rowOpenMode(view) === 'page') {
        const { pageId } = await api.databaseRowPage(sourceId, row.id);
        await refreshPages();
        navigate(`/${encodeURIComponent(pageId)}`);
      } else setPeekId(row.id);
    } catch { setError(t('dbx.row.loadFailed')); }
  };
  const update = async (row: api.DbRow, propertyId: string, value: api.DbValue) => {
    if (!sourceId || !canUpdate) return;
    try {
      const updated = await api.mutateDatabase(sourceId, { type: 'row.update', id: row.id, cells: { [propertyId]: value } });
      setRemote((current) => current?.sourceId === sourceId && (current.data?.revision ?? 0) <= updated.revision
        ? { sourceId, data: updated } : current);
      setError('');
    } catch { setError(t('dbx.saveFailed')); }
  };

  return <article className="qdb-dashboard-widget" data-dashboard-widget={widget.id}>
    <header><h3>{view?.name ?? t('dbx.dashboard.unavailable')}</h3>{controls}</header>
    <div className="qdb-dashboard-widget-content">
      {source && view ? <DatabaseSurface data={source} view={view} query={query} databaseId={canLoadSource ? sourceId : undefined}
        readOnly={!canUpdate} onOpenRow={controls || (!onOpen && !canLoadSource) ? undefined : (row) => void open(row)}
        onUpdate={canUpdate ? (row, property, value) => {
          if (isLocal) onUpdate?.(row, property, value);
          else void update(row, property.id, value);
        } : undefined}
      /> : <p className="qdb-empty">{t(remoteLoading ? 'common.loading' : 'dbx.dashboard.unavailable')}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    {sourceId && source && view && peekRow && !controls && <RowDetail databaseId={sourceId} row={peekRow} data={source}
      theme={theme} mode={rowOpenMode(view) === 'side' ? 'side' : 'center'} readOnly={!canUpdate}
      choices={source.relationOptions}
      onChange={(id, value) => void update(peekRow, id, value)}
      onOpenPage={(id) => navigate(`/${encodeURIComponent(id)}`)} onClose={() => setPeekId(undefined)} />}
  </article>;
}

export function DatabaseDashboard({ data, view, databaseId, query, readOnly, canLoadSource, startEditing, onSave, onOpen, onUpdate }: {
  data: api.DbData;
  view: api.DbView;
  databaseId?: string;
  query?: string;
  readOnly: boolean;
  canLoadSource: boolean;
  startEditing?: boolean;
  onSave?: (layout: DbDashboardRow[], expected: DbDashboardRow[]) => Promise<unknown>;
  onOpen?: LocatedRow;
  onUpdate?: UpdateCell;
}) {
  const { t } = useI18n();
  const current = view.dashboard ?? noRows;
  const [edit, setEdit] = useState<{ expected: DbDashboardRow[]; rows: DbDashboardRow[] } | undefined>(() =>
    startEditing ? { rows: current, expected: current } : undefined);
  const [picker, setPicker] = useState<WidgetPickerTarget>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const editing = !!edit && !!onSave;
  const rows = editing ? edit.rows : current;
  const total = rows.reduce((count, row) => count + row.widgets.length, 0);
  const revise = (next: DbDashboardRow[]) => {
    if (!saving) setEdit((old) => old && { ...old, rows: next });
  };
  const addRow = (widget: DbDashboardWidget): DbDashboardRow => ({ id: crypto.randomUUID(), height: 360, widgets: [widget] });

  function changeWidget(rowId: string, widgetId: string, map: (widget: DbDashboardWidget) => DbDashboardWidget[]) {
    revise(rows.flatMap((row) => {
      if (row.id !== rowId) return [row];
      const widgets = row.widgets.flatMap((widget) => widget.id === widgetId ? map(widget) : [widget]);
      return widgets.length ? [{ ...row, widgets }] : [];
    }));
  }
  function swap(row: DbDashboardRow, index: number, offset: number) {
    const next = [...row.widgets];
    [next[index], next[index + offset]] = [next[index + offset]!, next[index]!];
    revise(rows.map((item) => item.id === row.id ? { ...item, widgets: next } : item));
  }
  function saveWidget(sourceId: string | undefined, viewId: string) {
    if (!picker) return;
    const widget = { id: picker.widget?.id ?? crypto.randomUUID(), sourceId, viewId, width: picker.widget?.width ?? 25 };
    if (picker.rowId && picker.widget) changeWidget(picker.rowId, picker.widget.id, () => [widget]);
    else if (total < DASHBOARD_WIDGET_LIMIT) {
      if (!picker.rowId) revise([...rows, addRow(widget)]);
      else revise(rows.map((row) => row.id === picker.rowId && row.widgets.length < DASHBOARD_ROW_WIDGET_LIMIT
        ? { ...row, widgets: [...row.widgets, widget] } : row));
    }
    setPicker(undefined);
  }
  async function save() {
    if (!edit || !onSave || saving) return;
    setSaving(true);
    setError('');
    try { await onSave(edit.rows, edit.expected); setEdit(undefined); setPicker(undefined); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('dbx.saveFailed')); }
    finally { setSaving(false); }
  }
  return <section className="qdb-dashboard" aria-label={t('dbx.layout.dashboard')} data-dashboard-editing={editing || undefined}>
    {onSave && <header className="qdb-dashboard-toolbar">
      {editing ? <>
        <button type="button" onClick={() => { setPicker(undefined); setEdit(undefined); setError(''); }} disabled={saving}>{t('common.cancel')}</button>
        <button type="button" onClick={() => void save()} disabled={saving}>{t('dbx.dashboard.done')}</button>
      </> : <button type="button" onClick={() => setEdit({ rows: current, expected: current })}><Pencil size={15} />{t('dbx.dashboard.edit')}</button>}
    </header>}
    {error && <p role="alert">{error}</p>}
    {rows.map((row) => <div className="qdb-dashboard-row" key={row.id} data-dashboard-row={row.id}>
      <div className="qdb-dashboard-grid" style={{
        gridTemplateColumns: row.widgets.map(({ width }) => `minmax(0, ${width}fr)`).join(' '), height: row.height,
      }}>
        {row.widgets.map((widget, index) => <DashboardWidget key={widget.id} widget={widget}
          data={data} databaseId={databaseId} query={query} readOnly={readOnly || editing} canLoadSource={canLoadSource}
          onOpen={onOpen} onUpdate={onUpdate} controls={editing && <div className="qdb-dashboard-widget-controls">
            <button type="button" aria-label={t('dbx.dashboard.changeView')} onClick={() => setPicker({ rowId: row.id, widget })}>
              <Pencil size={14} /></button>
            <button type="button" aria-label={t('dbx.dashboard.moveLeft')} disabled={index === 0} onClick={() => swap(row, index, -1)}><ArrowLeft size={14} /></button>
            <button type="button" aria-label={t('dbx.dashboard.moveRight')} disabled={index === row.widgets.length - 1} onClick={() => swap(row, index, 1)}><ArrowRight size={14} /></button>
            <button type="button" aria-label={t('dbx.duplicate')} disabled={total >= DASHBOARD_WIDGET_LIMIT || row.widgets.length >= DASHBOARD_ROW_WIDGET_LIMIT}
              onClick={() => changeWidget(row.id, widget.id, (entry) => [entry, { ...entry, id: crypto.randomUUID() }])}><Copy size={14} /></button>
            <button type="button" aria-label={t('dbx.dashboard.removeWidget')} onClick={() => changeWidget(row.id, widget.id, () => [])}><Trash2 size={14} /></button>
            <label>{t('dbx.dashboard.width')} <input type="number" min="1" max="100" value={widget.width}
              onChange={(event) => {
                const width = event.currentTarget.valueAsNumber;
                if (Number.isInteger(width) && width >= 1 && width <= 100)
                  changeWidget(row.id, widget.id, (entry) => [{ ...entry, width }]);
              }} /></label>
            <label>{t('dbx.dashboard.moveToRow')} <select value={row.id} onChange={(event) => {
              const id = event.target.value;
              const target = rows.find((entry) => entry.id === id);
              if (id === row.id || (target && target.widgets.length >= DASHBOARD_ROW_WIDGET_LIMIT)) return;
              const moved = rows.flatMap((entry) => {
                if (entry.id === id) return [{ ...entry, widgets: [...entry.widgets, widget] }];
                if (entry.id !== row.id) return [entry];
                const widgets = entry.widgets.filter((other) => other.id !== widget.id);
                return widgets.length ? [{ ...entry, widgets }] : [];
              });
              revise(id === 'new' ? [...moved, addRow(widget)] : moved);
            }}>
              {rows.map((entry, index) => <option key={entry.id} value={entry.id}
                disabled={entry.id !== row.id && entry.widgets.length >= DASHBOARD_ROW_WIDGET_LIMIT}>
                {t('dbx.dashboard.row', { count: index + 1 })}
              </option>)}
              <option value="new">{t('dbx.dashboard.newRow')}</option>
            </select></label>
          </div>} />)}
      </div>
      {editing && <div className="qdb-dashboard-row-actions">
        <label>{t('dbx.dashboard.height')} <input type="number" min="180" max="1000" value={row.height}
          onChange={(event) => {
            const height = event.currentTarget.valueAsNumber;
            if (Number.isInteger(height) && height >= 180 && height <= 1000) revise(rows.map((entry) => entry.id === row.id ? { ...entry, height } : entry));
          }} /></label>
        {row.widgets.length < DASHBOARD_ROW_WIDGET_LIMIT && total < DASHBOARD_WIDGET_LIMIT && <button type="button"
          onClick={() => setPicker({ rowId: row.id })}><Plus size={15} />{t('dbx.dashboard.addWidget')}</button>}
      </div>}
    </div>)}
    {!editing && !rows.length && <p className="qdb-empty">{t('dbx.dashboard.empty')}</p>}
    {editing && total < DASHBOARD_WIDGET_LIMIT && <button className="qdb-dashboard-add-row" type="button"
      onClick={() => setPicker({})}><Plus size={15} />{t('dbx.dashboard.addRow')}</button>}
    {editing && picker && databaseId && <WidgetPicker key={JSON.stringify(picker)} target={picker}
      databaseId={databaseId} data={data} onSelect={saveWidget} onCancel={() => setPicker(undefined)} />}
  </section>;
}
