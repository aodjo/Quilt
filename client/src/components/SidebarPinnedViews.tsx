import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, FileText, Pencil, Plus, Table2, X } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  canPinSidebarView, SIDEBAR_NAME_LIMIT, SIDEBAR_PIN_DEFAULT_ITEM_LIMIT, SIDEBAR_PIN_ITEM_LIMITS,
  type SidebarViewPin,
} from '../../../worker/src/lib/sidebar-types';
import { useAppContext } from '../App';
import { sidebarLayoutEvents, useSidebarLayout } from '../hooks/useSidebarLayout';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { databaseRowsByArchive, databaseViewPath, linkedDatabaseViewPath, rowOpenMode, rowValue, seedNewRowStatus } from '../lib/databaseView';
import { subItemDisplay, subItemTree, subItemViewRows, walkSubItems } from '../lib/databaseSubItems';
import { PageActionMenu } from './PageActionMenu';
import { SidebarSettingsDialog } from './SidebarSettingsDialog';

function previewRows(data: api.DbData, view: api.DbView) {
  const rows = subItemViewRows({ ...data, rows: databaseRowsByArchive(data) }, view);
  if (!data.subItemsEnabled) return rows;
  const display = subItemDisplay(view);
  if (display === 'flat') return rows;
  const { roots, children } = subItemTree(rows);
  return display === 'cards' ? roots : walkSubItems(roots, children).map(({ row }) => row);
}

interface PinPreview { data: api.DbData; view: api.DbView }

async function fetchPreview(pin: Pick<SidebarViewPin, 'databaseId' | 'viewId' | 'kind' | 'hostPageId'>,
  workspaceId: string, signal: AbortSignal): Promise<PinPreview | null> {
  const data = pin.kind === 'linked' ? (await api.fetchLinkedDatabaseView(pin.viewId, signal,
    { workspaceId, hostPageId: pin.hostPageId })).data : await api.fetchDatabase(pin.databaseId, signal, workspaceId);
  const view = data.views.find(({ id }) => id === pin.viewId);
  return view && canPinSidebarView(view, data.schema.properties) ? { data, view } : null;
}

function PinnedSection({ pin, index }: { pin: SidebarViewPin; index: number }) {
  const layout = useSidebarLayout()!;
  const { active, workspaceId, change, refresh, saving } = layout;
  const { t } = useI18n();
  const { refreshPages } = useAppContext();
  const navigate = useNavigate();
  const location = useLocation();
  const [expanded, setExpanded] = useState(true);
  const [preview, setPreview] = useState<PinPreview | null>();
  const [creating, setCreating] = useState(false);
  const [rowError, setRowError] = useState('');
  const [draft, setDraft] = useState<{ label: string; itemLimit: number; hidePageIcon: boolean }>();
  const loading = useRef<AbortController>(null);
  const openRequest = useRef(false);
  const { databaseId, viewId, kind, hostPageId } = pin;
  const previewAllowed = pin.previewAvailable !== false;

  useEffect(() => {
    if (!expanded || !previewAllowed) return;
    const controller = new AbortController();
    loading.current = controller;
    let sequence = 0;
    const update = () => {
      const request = ++sequence;
      void fetchPreview({ databaseId, viewId, kind, hostPageId }, workspaceId, controller.signal).then(
        (value) => {
          if (request === sequence && !controller.signal.aborted) setPreview(value);
        },
        (reason) => {
          if (request !== sequence || controller.signal.aborted) return;
          setPreview(null);
          if (reason instanceof api.ApiError && [401, 403, 404].includes(reason.status)) void refresh();
        },
      );
    };
    update();
    const timer = window.setInterval(() => { if (!document.hidden) update(); }, 5000);
    for (const event of sidebarLayoutEvents) window.addEventListener(event, update);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      for (const event of sidebarLayoutEvents) window.removeEventListener(event, update);
    };
  }, [databaseId, expanded, hostPageId, kind, previewAllowed, refresh, viewId, workspaceId]);

  const path = pin.kind === 'linked' ? linkedDatabaseViewPath(databaseId, viewId) : databaseViewPath(databaseId, viewId);
  const currentView = new URLSearchParams(location.search).get(pin.kind === 'linked' ? 'linkedView' : 'view');
  const isCurrent = location.pathname === `/${databaseId}` && currentView === viewId;
  const label = pin.label || (viewId === 'default' && pin.name === 'Table' ? t('dbx.layout.table') : pin.name) || t('common.untitled');
  const rows = previewAllowed && preview ? previewRows(preview.data, preview.view) : [];
  const title = preview?.data.schema.properties.find((property) => property.type === 'title');
  const itemLimit = pin.itemLimit ?? SIDEBAR_PIN_DEFAULT_ITEM_LIMIT;
  const canCreate = previewAllowed && (preview?.data.permission === 'edit' || preview?.data.permission === 'full');
  const rowPath = (row: api.DbRow) => {
    if (kind === 'linked') return `/${encodeURIComponent(databaseId)}?row=${encodeURIComponent(row.id)}`;
    if (preview && rowOpenMode(preview.view) === 'page' && row.pageId) return `/${encodeURIComponent(row.pageId)}`;
    return `${path}&row=${encodeURIComponent(row.id)}`;
  };

  const openRow = async (row: api.DbRow) => {
    if (openRequest.current) return;
    const signal = loading.current?.signal;
    if (signal?.aborted) return;
    openRequest.current = true;
    setRowError('');
    try {
      if (kind === 'database' && preview && rowOpenMode(preview.view) === 'page' && !row.pageId) {
        const { pageId } = await api.databaseRowPage(databaseId, row.id, workspaceId);
        if (signal?.aborted) return;
        await refreshPages();
        if (!signal?.aborted) navigate(`/${encodeURIComponent(pageId)}`);
      } else {
        navigate(rowPath(row));
      }
    } catch (cause) {
      if (!signal?.aborted) setRowError(cause instanceof api.ApiError ? cause.message : t('dbx.row.loadFailed'));
    } finally {
      openRequest.current = false;
    }
  };

  const addRow = async () => {
    if (!preview || !canCreate || creating || openRequest.current) return;
    const { data, view } = preview;
    const signal = loading.current?.signal;
    const now = new Date().toISOString();
    const row: api.DbRow = { id: crypto.randomUUID(), cells: seedNewRowStatus(data, view, {}, view.defaultTemplateId),
      createdAt: now, updatedAt: now };
    setCreating(true);
    setRowError('');
    try {
      const result = await api.mutateDatabase(databaseId, { type: 'row.add', row, templateId: view.defaultTemplateId,
        ...(kind === 'database' && { viewId }) }, workspaceId);
      const added = result.rows.find(({ id }) => id === row.id);
      window.dispatchEvent(new CustomEvent('quilt:database-view-index-changed', { detail: databaseId }));
      if (added && !signal?.aborted) await openRow(added);
    } catch (cause) {
      if (!signal?.aborted) setRowError(cause instanceof api.ApiError ? cause.message : t('dbx.saveFailed'));
    } finally {
      if (!signal?.aborted) setCreating(false);
    }
  };

  const update = async () => {
    if (draft && await change({ type: 'pin.update', tabId: active.id, pinId: pin.id,
      patch: { ...draft, label: draft.label.trim() || null } })) setDraft(undefined);
  };

  return <section className="sidebar-pinned-view" data-sidebar-pin-view={viewId}>
    <div className="sidebar-pinned-heading">
      <button type="button" className="sidebar-pin-toggle" data-sidebar-pin-toggle="" aria-expanded={expanded}
        aria-label={t('sidebar.layout.togglePin', { name: label })} onClick={() => setExpanded((value) => !value)}>
        {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      </button>
      <Link to={path} data-sidebar-pin-link="" aria-current={isCurrent ? 'page' : undefined}
        className="sidebar-pin-link" title={`${pin.databaseName} · ${label}`}>
        <Table2 size={15} aria-hidden="true" /><span>{label}</span>
      </Link>
      <span data-sidebar-pin-settings=""><PageActionMenu label={t('sidebar.layout.pinSettings', { name: label })} groups={[[
        { id: 'pin-edit', label: t('sidebar.layout.configurePin'), icon: <Pencil size={15} />, disabled: saving,
          run: () => setDraft({ label: pin.label ?? '', itemLimit, hidePageIcon: !!pin.hidePageIcon }) },
        { id: 'pin-up', label: t('sidebar.layout.movePinUp'), icon: <ArrowUp size={15} />, disabled: saving || index === 0,
          run: () => void change({ type: 'pin.move', tabId: active.id, pinId: pin.id, beforeId: active.pins[index - 1]?.id ?? null }) },
        { id: 'pin-down', label: t('sidebar.layout.movePinDown'), icon: <ArrowDown size={15} />, disabled: saving || index >= active.pins.length - 1,
          run: () => void change({ type: 'pin.move', tabId: active.id, pinId: pin.id, beforeId: active.pins[index + 2]?.id ?? null }) },
      ], [{ id: 'pin-remove', label: t('sidebar.layout.removePin'), icon: <X size={15} />, disabled: saving,
        run: () => void change({ type: 'pin.delete', tabId: active.id, pinId: pin.id }) }]]} /></span>
    </div>
    {expanded && <>
      {(!previewAllowed || preview === null) ? <p className="sidebar-tabs-status">{t('sidebar.layout.previewUnavailable')}</p> :
        !preview ? <p className="sidebar-tabs-status" role="status">{t('common.loading')}</p> :
        rows.length === 0 ? <p className="sidebar-tabs-status">{t('sidebar.layout.noRows')}</p> :
        <ul className="sidebar-pin-rows">
          {rows.slice(0, itemLimit).map((row) => {
            const icon = preview.data.rowIcons?.[row.id];
            return <li key={row.id}><Link data-sidebar-pin-row={row.id} to={rowPath(row)}
              onClick={(event) => {
                if (kind !== 'database' || row.pageId || rowOpenMode(preview.view) !== 'page' || event.button !== 0 ||
                  event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
                event.preventDefault();
                void openRow(row);
              }}>
              {!pin.hidePageIcon && <span className="sidebar-pin-row-icon" aria-hidden="true">{icon || <FileText size={14} />}</span>}
              <span>{String(title ? rowValue(preview.data, row, title) ?? '' : '') || t('common.untitled')}</span>
            </Link></li>;
          })}
        </ul>}
      {rows.length > itemLimit && <Link className="sidebar-pin-more" to={path}>{t('sidebar.layout.viewAll')}</Link>}
      {canCreate && <button type="button" className="sidebar-pin-more" data-sidebar-pin-add-row="" disabled={creating}
        onClick={() => void addRow()}><Plus size={14} aria-hidden="true" />{t('dbx.newRow')}</button>}
      {rowError && <p className="sidebar-tabs-status" role="alert">{rowError}</p>}
    </>}
    {draft && <SidebarSettingsDialog title={t('sidebar.layout.configurePin')} busy={saving}
      onClose={() => setDraft(undefined)} onSubmit={() => void update()}
      action={<button type="submit" className="modal-btn primary" data-sidebar-pin-save="" disabled={saving}>{t('dbx.save')}</button>}>
      <label>{t('sidebar.layout.pinName')}<input className="modal-input" data-sidebar-pin-label="" maxLength={SIDEBAR_NAME_LIMIT}
        value={draft.label} placeholder={pin.name} onChange={(event) => setDraft({ ...draft, label: event.currentTarget.value })} /></label>
      <label>{t('sidebar.layout.itemLimit')}
        <select className="modal-input" data-sidebar-pin-item-limit="" value={draft.itemLimit}
          onChange={(event) => setDraft({ ...draft, itemLimit: Number(event.currentTarget.value) })}>
          {SIDEBAR_PIN_ITEM_LIMITS.map((limit) => <option key={limit} value={limit}>{limit}</option>)}
        </select>
      </label>
      <label className="sidebar-pin-icon-option"><input type="checkbox" checked={!draft.hidePageIcon}
        onChange={(event) => setDraft({ ...draft, hidePageIcon: !event.currentTarget.checked })} />{t('sidebar.layout.showPageIcons')}</label>
      {layout.error && <p role="alert">{layout.error}</p>}
    </SidebarSettingsDialog>}
  </section>;
}

export function SidebarPinnedViews() {
  const { t } = useI18n();
  const layout = useSidebarLayout();
  if (!layout) return null;
  const { active } = layout;
  if (!active.pins.length) {
    return active.id === 'home' ? null : <p className="sidebar-tabs-status">{t('sidebar.layout.emptyTab')}</p>;
  }
  return <div className="sidebar-pinned-views" key={active.id} aria-label={t('sidebar.layout.pinnedViews')}>
    {active.pins.map((pin, index) => <PinnedSection key={pin.id} pin={pin} index={index} />)}
  </div>;
}
