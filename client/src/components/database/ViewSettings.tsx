import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, ArrowUp, ArrowDown, ArrowLeft, Trash2 } from 'lucide-react';
import type { DbData, DbView, DbViewAggregation } from '../../lib/api';
import {
  DATABASE_VIEW_TYPES,
  FEED_LOAD_LIMITS,
  TIMELINE_LOAD_LIMITS,
  defaultCalendarHiddenProperties,
  databaseSortPropertyAllowed,
  pruneDatabaseSorts,
  supportsNestedSubItems,
  withDefaultSubItemFilter,
  type DbConditionalColorOperation,
  type DbConditionalColorRule,
  type DbDependencySettings,
  type DbFormView,
} from '../../../../worker/src/lib/database-types';
import { DATABASE_DATE_TYPES } from '../../../../worker/src/lib/database-date';
import { databaseCalendarDateProperties } from '../../../../worker/src/lib/database-formula';
import { supportsDatabaseConditionalColor } from '../../../../worker/src/lib/database-conditional-colors';
import { pruneFilterExpressions } from '../../../../worker/src/lib/database-filters';
import { supportsDatabaseFormQuestion } from '../../../../worker/src/lib/database-form';
import { databaseMapProperty } from '../../../../worker/src/lib/database-place';
import {
  DEFAULT_DATABASE_GROUP_RANGE,
  getGroupProperty,
  isDatabaseGroupRange,
} from '../../../../worker/src/lib/database-grouping';
import { timelineColumns, timelineColumnWidth } from '../../../../worker/src/lib/database-timeline';
import { useI18n } from '../../i18n';
import { allowedCellAggregations } from '../../lib/databaseCells';
import { computedDatabaseDateProperties } from '../../lib/databaseDateFilters';
import { supportsDatabaseGrouping } from '../../lib/databaseGrouping';
import { rowOpenMode, rowValue } from '../../lib/databaseView';
import { subItemDisplay, subItemFilter } from '../../lib/databaseSubItems';
import { ChartSettings } from './ChartSettings';
import { DatabaseConditionalColorSettings } from './DatabaseConditionalColorSettings';
import { DatabaseDependencySettings } from './DatabaseDependencySettings';
import { TableFilterPanel, type TableFilters } from './TableFilterPanel';
import { DatabaseFilterSettings } from './DatabaseFilterSettings';
import { DatabaseGroupSettings } from './DatabaseGroupSettings';
import { DatabasePropertyManager, type DatabasePropertyManagement } from './DatabasePropertyManager';
import { DatabaseViewActionDialog } from './DatabaseViewActionDialog';
import { ViewSettingsOverview, type ViewSettingsLock } from './ViewSettingsOverview';
import type { CellChoice } from './CellValue';
import { databaseViewIcons } from './database-view-icons';
import './view-settings-panel.css';
import './row-hierarchy.css';

const ROW_OPEN_MODES = ['side', 'center', 'page'] as const;
type ImmediateLayoutChange = Partial<Pick<DbView,
  'calendarDisplayUnit' | 'calendarShowWeekends' | 'groupBy' | 'groupSettings' | 'subGroupBy' | 'subGroupSettings'
>>;

export interface DatabaseViewSettingsChanges {
  subItemsEnabled?: boolean;
  dependencies?: DbDependencySettings | null;
  mapPlaceName?: string;
}

export function ViewSettings({
  data,
  view,
  creating = false,
  initialTab = 'layout',
  anchor,
  copyPath,
  readOnly = false,
  showTemplateDefault = false,
  canConfigureDatabase = false,
  allowDashboard = true,
  allowForm = true,
  personalView = false,
  choices,
  propertyManagement,
  onRowLayout,
  onViewArchived,
  onManageSources,
  databaseLock,
  onConditionalColorsChange,
  tableFilters,
  onImmediateLayoutChange,
  onSave,
  onDelete,
  onClose,
}: {
  data: DbData;
  view: DbView;
  creating?: boolean;
  initialTab?: string;
  anchor?: HTMLElement;
  copyPath?: string;
  readOnly?: boolean;
  showTemplateDefault?: boolean;
  canConfigureDatabase?: boolean;
  allowDashboard?: boolean;
  allowForm?: boolean;
  personalView?: boolean;
  choices?: Record<string, CellChoice[]>;
  propertyManagement?: DatabasePropertyManagement;
  onRowLayout?: () => void;
  onViewArchived?: () => void;
  onManageSources?: () => void;
  databaseLock?: ViewSettingsLock<Promise<unknown>>;
  onConditionalColorsChange?: (operation: DbConditionalColorOperation, rules: DbConditionalColorRule[]) => Promise<DbConditionalColorRule[]>;
  tableFilters?: TableFilters;
  onImmediateLayoutChange?: (change: ImmediateLayoutChange) => Promise<void>;
  onSave: (view: DbView, settings: DatabaseViewSettingsChanges) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const initialHiddenProperties = creating && view.type === 'calendar' ? [] : view.hiddenProperties;
  const [draft, setDraft] = useState<DbView>(() => ({
    ...structuredClone(view),
    ...(creating && view.type === 'calendar' && { hiddenProperties: defaultCalendarHiddenProperties(data.schema.properties) }),
  }));
  const [subItemsDraft, setSubItemsDraft] = useState<boolean>();
  const [dependencyDraft, setDependencyDraft] = useState<DbDependencySettings | null>();
  const [selectedTab, setTab] = useState(initialTab),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null),
    origin = useRef(anchor ?? (document.activeElement as HTMLElement | null));
  const backButton = useRef<HTMLButtonElement>(null);
  const lastSection = useRef<string>(undefined);
  const panel = !!anchor;
  const adding = creating && panel;
  const [choosing, setChoosing] = useState(adding);
  const [advanced, setAdvanced] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const [named, setNamed] = useState(false);
  const blocked = !!databaseLock?.blocked;
  const tab = choosing ? 'choose' : blocked ? 'overview' : selectedTab;
  const directGroups = panel && initialTab === 'group.settings' && tab === initialTab && view.type === 'table' &&
    !!onImmediateLayoutChange && !creating;
  const [pickingFilter, setPickingFilter] = useState(false);
  const directFilters = tab === 'filters' && view.type === 'table' && !readOnly ? tableFilters : undefined;
  const overview = panel && tab === 'overview';
  const properties = data.schema.properties;
  const initialQuestionCount = creating && draft.type === 'form'
    ? properties.filter(({ type }) => type !== 'title' && supportsDatabaseFormQuestion(type)).length
    : 0;
  const valueProperties = properties.filter(({ type }) => type !== 'button');
  const sortProperties = valueProperties.filter(databaseSortPropertyAllowed);
  const draftSorts = pruneDatabaseSorts(draft.sorts, properties);
  const computedDateProperties = useMemo(() => computedDatabaseDateProperties({ schema: data.schema, computed: data.computed }),
    [data.schema, data.computed]);
  const tableColumns = timelineColumns(properties, draft.timelineColumns);
  const calendarDates = useMemo(() => draft.type === 'calendar' ? databaseCalendarDateProperties(properties) : [],
    [draft.type, properties]);
  const dates = properties.filter((property) =>
    DATABASE_DATE_TYPES.some((type) => type === property.type),
  );
  const subItemsEnabled = subItemsDraft ?? !!data.subItemsEnabled;
  const draftWithSubItemDefaults = withDefaultSubItemFilter(draft,
    subItemsEnabled && (creating || !data.subItemsEnabled || !supportsNestedSubItems(view.type)));
  const immediateColors = !creating && !!onConditionalColorsChange;
  const showColorSettings = !readOnly && supportsDatabaseConditionalColor(draft.type) &&
    (!immediateColors || draft.type === view.type);
  const nestedSubItems = supportsNestedSubItems(draft.type);
  const sections = blocked ? [] : personalView ? ['filters', 'sorts'] : [
    'layout', ...(draft.type === 'dashboard' ? [] : ['filters', 'sorts', ...(draft.type === 'chart' ? [] : ['properties'])]),
    ...(propertyManagement && !creating ? ['editProperties'] : []),
    ...(supportsDatabaseGrouping(draft.type) ? ['group.settings'] : []),
    ...(showColorSettings ? ['color.settings'] : []),
    ...(draft.type === 'timeline' ? ['timeline.tableColumns'] : []),
    ...(canConfigureDatabase || (subItemsEnabled && draft.type !== 'chart') ? ['subItems.settings'] : []),
    ...(canConfigureDatabase ? ['dependencies.settings'] : []),
  ];
  const overviewChanged = overview && !blocked && (subItemsDraft !== undefined || dependencyDraft !== undefined ||
    Object.keys(draft).some((key) => key !== 'conditionalColors' &&
      JSON.stringify(draft[key as keyof DbView]) !== JSON.stringify(view[key as keyof DbView])));
  const invalidGroupRange = (['group', 'subgroup'] as const).some((axis) => {
    const settings = axis === 'group' ? draft.groupSettings : draft.subGroupSettings;
    return (
      settings?.mode === 'numberRange' &&
      settings.propertyId === getGroupProperty(data, draft, axis)?.id &&
      !isDatabaseGroupRange(settings.range ?? DEFAULT_DATABASE_GROUP_RANGE)
    );
  });
  const patch = (fields: Partial<DbView>) => setDraft((current) => ({ ...current, ...fields }));
  const persistLayout = async (change: ImmediateLayoutChange) => {
    if (creating || (!directGroups && view.type !== 'calendar') || !onImmediateLayoutChange) {
      patch(change);
      return;
    }
    setBusy(true);
    setError('');
    try {
      patch(change);
      await onImmediateLayoutChange(change);
    } catch (cause) {
      setDraft(draft);
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const changeConditionalColors = async (operation: DbConditionalColorOperation, rules: DbConditionalColorRule[]) => {
    if (busy) return;
    if (!immediateColors || !onConditionalColorsChange) {
      patch({ conditionalColors: rules });
      return;
    }
    setBusy(true);
    setError('');
    try {
      patch({ conditionalColors: await onConditionalColorsChange(operation, rules) });
    } catch (error) {
      setError(error instanceof Error ? error.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previous = origin.current;
    element.showModal();
    return () => {
      element.close();
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!anchor || !element) return;
    const position = () => {
      if (!anchor.isConnected) return;
      const bounds = anchor.getBoundingClientRect();
      if (adding) {
        const left = Math.max(12, Math.min(bounds.left, innerWidth - element.offsetWidth - 12));
        const top = Math.max(12, Math.min(bounds.bottom + 6, innerHeight - 410));
        element.style.left = left + 'px';
        element.style.right = 'auto';
        element.style.setProperty('--qdb-view-panel-top', top + 'px');
        return;
      }
      const tools = anchor.closest('.qdb-tools')?.getBoundingClientRect() ?? bounds;
      const right = Math.min(innerWidth - Math.min(element.offsetWidth, innerWidth - 24) - 12, innerWidth - tools.right);
      element.style.setProperty('--qdb-view-panel-right', `${Math.max(12, right)}px`);
      element.style.setProperty('--qdb-view-panel-top', `${Math.max(12, Math.min(bounds.bottom + 8, innerHeight - 360))}px`);
    };
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [anchor, adding]);
  useLayoutEffect(() => {
    if (!adding) return;
    if (choosing) dialog.current?.querySelector<HTMLButtonElement>('.qdb-layout-grid button')?.focus();
    else nameInput.current?.select();
  }, [adding, choosing]);
  useLayoutEffect(() => {
    if (!panel || adding) return;
    if (overview && lastSection.current) {
      dialog.current?.querySelector<HTMLButtonElement>(`[data-view-settings-section="${lastSection.current}"]`)?.focus();
    } else if (!overview) backButton.current?.focus();
  }, [panel, overview, adding]);

  const copyView = async () => {
    if (!copyPath) return;
    setError('');
    try {
      await navigator.clipboard.writeText(new URL(copyPath, window.location.origin).href);
      setCopied(true);
    } catch {
      setError(t('dbx.viewMenu.copyFailed'));
    }
  };
  const changeDatabaseLock = async (scope: 'everyone' | 'personal', locked: boolean) => {
    setBusy(true);
    setError('');
    try {
      await databaseLock?.onChange?.(scope, locked);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const save = async (form?: DbFormView) => {
    setBusy(true);
    setError('');
    try {
      const changeSubItems =
        canConfigureDatabase && subItemsDraft !== undefined && subItemsDraft !== !!data.subItemsEnabled
          ? subItemsDraft
          : undefined;
      const filters = pruneFilterExpressions(draft.filters, (filter) =>
        filter.statusTargets === undefined || filter.statusTargets.length > 0,
      );
      const conditionalColors = draft.conditionalColors && (supportsDatabaseConditionalColor(draft.type)
        ? draft.conditionalColors.map((rule) => {
          const { condition } = rule;
          return {
            ...rule,
            applyTo: draft.type === 'table' ? rule.applyTo : 'row' as const,
            condition: condition.statusTargets?.length === 0 ? { ...condition, statusTargets: undefined } : condition,
          };
        }) : []);
      await onSave({ ...draftWithSubItemDefaults, filters, sorts: draftSorts, conditionalColors, ...(form && { form }) }, {
        subItemsEnabled: changeSubItems,
        dependencies: canConfigureDatabase ? dependencyDraft : undefined,
        ...(canConfigureDatabase && draft.type === 'map' && (creating || view.type !== 'map') && { mapPlaceName: t('dbx.map.defaultProperty') }),
      });
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!confirm) {
      setConfirm(true);
      return;
    }
    setBusy(true);
    try {
      await onDelete?.();
      onClose();
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  };
  const chooseLayout = (type: DbView['type']) => {
    if (choosing) setChoosing(false);
    patch({
      ...(choosing && !named && { name: t(type === 'form' ? 'dbx.form.editor' : 'dbx.layout.' + type) }),
      type,
      ...(draft.type === 'calendar' && type !== 'calendar' && properties.some(({ id, type }) =>
        id === draft.dateProperty && (type === 'formula' || type === 'rollup')) && { dateProperty: '' }),
      ...((creating || view.type !== 'calendar') && draft.type === 'calendar' && type !== 'calendar' && {
        hiddenProperties: initialHiddenProperties,
      }),
      ...(creating && type === 'feed' && draft.type !== 'feed' && {
        hiddenProperties: properties.filter((property) => property.type !== 'title').map(({ id }) => id),
        rowOpenMode: null,
      }),
      ...(creating && type !== 'feed' && draft.type === 'feed' && {
        hiddenProperties: initialHiddenProperties,
        rowOpenMode: view.rowOpenMode,
      }),
      ...((creating || view.type !== 'calendar') && draft.type !== 'calendar' && type === 'calendar' && {
        hiddenProperties: defaultCalendarHiddenProperties(properties),
      }),
    });
  };
  const layouts = DATABASE_VIEW_TYPES.filter((type) => {
    if (!creating && view.type === 'form') return type === 'form' && allowForm;
    if (type === 'form') return creating && allowForm && data.permission === 'full';
    return type !== 'dashboard' || allowDashboard;
  });
  const layoutPicker = (
    <div className="qdb-layout-grid">
      {layouts.map((type) => {
        const Icon = databaseViewIcons[type];
        return (
          <button
            type="button"
            key={type}
            disabled={readOnly}
            aria-pressed={choosing ? undefined : draft.type === type}
            onClick={() => chooseLayout(type)}
          >
            {panel && <Icon size={19} strokeWidth={1.6} aria-hidden="true" />}
            {t(`dbx.layout.${type}`)}
          </button>
        );
      })}
    </div>
  );
  const settingsDialog = createPortal(
    <dialog
      ref={dialog}
      className={`qdb-settings${panel ? ' qdb-view-settings-panel' : ''}`}
      aria-label={t(creating ? 'dbx.newView' : 'dbx.viewSettings')}
      data-direct-filters={directFilters ? true : undefined}
      data-direct-groups={directGroups || undefined}
      data-view-settings-panel={panel || undefined}
      data-create-view={adding ? choosing ? 'choose' : 'details' : undefined}
      onClick={(event) => {
        if (!panel || busy || event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (directFilters && pickingFilter) setPickingFilter(false);
        else if (!busy) onClose();
      }}
    >
      <header>
        {directFilters && pickingFilter && <button type="button" aria-label={t('dbx.filter.back')}
          onClick={() => setPickingFilter(false)}><ArrowLeft size={16} /></button>}
        {adding && !choosing && <button type="button" aria-label={t('dbx.viewPanel.back')} disabled={busy}
          onClick={() => { setError(''); setTab('layout'); setAdvanced(false); setChoosing(true); }}>
          <ArrowLeft size={17} aria-hidden="true" />
        </button>}
        {panel && !adding && !overview && !directGroups && !directFilters && <button ref={backButton} type="button" data-view-settings-back=""
          aria-label={t('dbx.viewPanel.back')} disabled={busy} onClick={() => { setError(''); setTab('overview'); }}>
          <ArrowLeft size={17} aria-hidden="true" />
        </button>}
        <h2>{adding ? t(choosing ? 'dbx.newView' : 'dbx.layout.' + draft.type) : t(directFilters && pickingFilter ? 'dbx.addFilter' : directGroups ? 'dbx.group.title' : panel && !overview ? `dbx.${tab}` : creating ? 'dbx.newView' : 'dbx.viewSettings')}</h2>
        <button type="button" aria-label={t('dbx.close')} onClick={onClose} disabled={busy}>
          <X size={18} />
        </button>
      </header>
      {(!panel || (adding && advanced)) && <nav aria-label={t('dbx.viewSettings')}>
        {sections.map((name) => (
          <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
            {t(`dbx.${name}`)}
          </button>
        ))}
        {!creating && onViewArchived && <button type="button" data-database-view-archived="" disabled={busy} onClick={onViewArchived}>
          {t('page.archive.viewDatabase')}
        </button>}
      </nav>}
      <section className={`qdb-settings-content${overview ? ' qdb-view-settings-overview' : ''}`} key={panel ? tab : undefined}>
        {choosing && <>
          {layoutPicker}
          {onManageSources && <button type="button" className="qdb-text-button"
            onClick={() => { onClose(); onManageSources(); }}>
            <Plus size={15} />{t('dbx.dataSources.manage')}
          </button>}
        </>}
        {overview && <ViewSettingsOverview data={data} draft={draft} sections={sections} readOnly={readOnly} busy={busy}
          copied={copied} onName={(name) => patch({ name })}
          onSection={(section) => { lastSection.current = section; setError(''); setTab(section); }}
          onCopy={copyPath ? () => void copyView() : undefined} onArchive={onViewArchived}
          onManageSources={onManageSources ? () => { onClose(); onManageSources(); } : undefined}
          databaseLock={databaseLock && {
            ...databaseLock,
            onChange: databaseLock.onChange ? (scope, locked) => void changeDatabaseLock(scope, locked) : undefined,
          }} />}
        {tab === 'color.settings' && showColorSettings && (
          <DatabaseConditionalColorSettings data={data} view={draft} disabled={busy} immediate={immediateColors}
            computedDateProperties={computedDateProperties} onChange={(operation, rules) => void changeConditionalColors(operation, rules)} />
        )}
        {tab === 'group.settings' && (
          <DatabaseGroupSettings
            compact={directGroups}
            data={data}
            view={draft}
            readOnly={readOnly || busy}
            onChange={directGroups ? (change) => {
              if (change.groupSettings?.mode === 'numberRange') patch(change);
              else void persistLayout(change);
            } : patch}
          />
        )}
        {canConfigureDatabase && tab === 'dependencies.settings' && (
          <DatabaseDependencySettings
            config={dependencyDraft === undefined ? data.dependencies ?? null : dependencyDraft}
            view={draft}
            properties={properties}
            disabled={busy || readOnly}
            onChange={setDependencyDraft}
          />
        )}
        {tab === 'subItems.settings' && (
          <>
            {canConfigureDatabase && (
              <label className="qdb-settings-checkbox">
                <input
                  type="checkbox"
                  checked={subItemsEnabled}
                  disabled={busy}
                  onChange={(event) => setSubItemsDraft(event.target.checked)}
                />
                {t('dbx.subItems.enable')}
              </label>
            )}
            {subItemsEnabled && draft.type !== 'chart' && (
              <>
                <label>
                  {t('dbx.subItems.display')}
                  <select
                    aria-label={t('dbx.subItems.display')}
                    value={subItemDisplay(draft)}
                    disabled={readOnly || busy}
                    onChange={(event) =>
                      patch({ subItemsDisplay: event.target.value as DbView['subItemsDisplay'] })
                    }
                  >
                    <option value={nestedSubItems ? 'nested' : 'cards'}>
                      {t(nestedSubItems ? 'dbx.subItems.nested' : 'dbx.subItems.cards')}
                    </option>
                    <option value="flat">{t('dbx.subItems.flat')}</option>
                  </select>
                </label>
                {nestedSubItems && (
                  <label>
                    {t('dbx.subItems.filter')}
                    <select
                      aria-label={t('dbx.subItems.filter')}
                    value={subItemFilter(draftWithSubItemDefaults)}
                      disabled={readOnly || busy}
                      onChange={(event) =>
                        patch({ subItemsFilter: event.target.value as DbView['subItemsFilter'] })
                      }
                    >
                      <option value="all">{t('dbx.subItems.filterAll')}</option>
                      <option value="parents">{t('dbx.subItems.filterParents')}</option>
                      <option value="children">{t('dbx.subItems.filterChildren')}</option>
                    </select>
                  </label>
                )}
              </>
            )}
          </>
        )}
        {tab === 'layout' && (
          <>
            {(!panel || adding) && <label>
              {t('dbx.viewName')}
              <input
                ref={nameInput}
                value={draft.name}
                disabled={readOnly || busy}
                onChange={(event) => { setNamed(true); patch({ name: event.target.value }); }}
                onKeyDown={(event) => {
                  if (adding && event.key === 'Enter' && !event.nativeEvent.isComposing && !initialQuestionCount &&
                    draft.name.trim() && !invalidGroupRange && !busy) {
                    event.preventDefault();
                    void save();
                  }
                }}
                autoFocus
              />
            </label>}
            {!adding && layoutPicker}
            {showTemplateDefault && draft.type !== 'chart' && draft.type !== 'form' && draft.type !== 'dashboard' && (
              <label>
                {t('dbx.templates.defaultForView')}
                <select
                  aria-label={t('dbx.templates.defaultForView')}
                  value={
                    draft.defaultTemplateId === null ? 'blank'
                    : draft.defaultTemplateId ? `template:${draft.defaultTemplateId}`
                    : 'inherit'
                  }
                  disabled={readOnly || busy}
                  onChange={(event) => {
                    const value = event.target.value;
                    patch({
                      defaultTemplateId: value === 'blank'
                        ? null
                        : data.templates?.find(({ id }) => value === `template:${id}`)?.id,
                    });
                  }}
                >
                  <option value="inherit">{t('dbx.templates.inheritDefault')}</option>
                  <option value="blank">{t('dbx.templates.blankDefault')}</option>
                  {data.templates?.map(({ id, name }) => (
                    <option key={id} value={`template:${id}`}>{name}</option>
                  ))}
                </select>
              </label>
            )}
            {draft.type === 'chart' ? (
              <ChartSettings
                chart={draft.chart}
                properties={properties}
                readOnly={readOnly}
                onChange={(chart) => patch({ chart })}
              />
            ) : draft.type !== 'dashboard' && <label>
              {t('dbx.openPagesIn')}
              <select
                aria-label={t('dbx.openPagesIn')}
                value={draft.rowOpenMode ?? ''}
                disabled={readOnly}
                onChange={(event) =>
                  patch({
                    rowOpenMode:
                      ROW_OPEN_MODES.find((mode) => mode === event.target.value) ?? null,
                  })
                }
              >
                <option value="">
                  {t('dbx.openMode.default', {
                    mode: t(`dbx.openMode.${rowOpenMode({ type: draft.type })}`),
                  })}
                </option>
                {ROW_OPEN_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`dbx.openMode.${mode}`)}
                  </option>
                ))}
              </select>
            </label>}
            {onRowLayout && draft.type !== 'dashboard' && <button type="button" className="qdb-text-button" data-row-layout-open=""
              aria-haspopup="dialog" disabled={busy} onClick={onRowLayout}>
              {t('dbx.row.layoutSettings')}
            </button>}
            {draft.type === 'map' && <label>{t('dbx.map.by')}
              <select aria-label={t('dbx.map.by')} value={databaseMapProperty(data, draft)?.id ?? ''}
                disabled={readOnly || !databaseMapProperty(data, draft)} onChange={(event) => patch({ mapBy: event.target.value })}>
                {!databaseMapProperty(data, draft) && <option value="">{t('dbx.map.defaultProperty')}</option>}
                {properties.filter(({ type }) => type === 'place').map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>}
            {draft.type === 'feed' && <>
              <label>
                {t('sidebar.layout.showPageIcons')}
                <input type="checkbox" checked={draft.showPageIcons !== false} disabled={readOnly}
                  onChange={(event) => patch({ showPageIcons: event.currentTarget.checked })} />
              </label>
              <label>
                {t('dbx.feed.wrapProperties')}
                <input type="checkbox" checked={!!draft.feedWrapProperties} disabled={readOnly}
                  onChange={(event) => patch({ feedWrapProperties: event.currentTarget.checked })} />
              </label>
              <label>
                {t('dbx.feed.showAuthor')}
                <input type="checkbox" checked={draft.feedShowAuthor !== false} disabled={readOnly}
                  onChange={(event) => patch({ feedShowAuthor: event.currentTarget.checked })} />
              </label>
              <label>
                {t('dbx.feed.initialLoad')}
                <select value={draft.feedLoadLimit ?? 10} disabled={readOnly}
                  onChange={(event) => patch({ feedLoadLimit: FEED_LOAD_LIMITS.find((limit) => limit === Number(event.target.value)) })}>
                  {FEED_LOAD_LIMITS.map((limit) => <option key={limit} value={limit}>{limit}</option>)}
                </select>
              </label>
            </>}
            {draft.type === 'calendar' && <label>
              {t('dbx.calendar.displayUnit')}
              <select value={draft.calendarDisplayUnit ?? 'month'} disabled={readOnly || busy}
                onChange={(event) => void persistLayout({
                  calendarDisplayUnit: event.currentTarget.value === 'week' ? 'week' : 'month',
                })}>
                <option value="month">{t('dbx.calendar.unit.month')}</option>
                <option value="week">{t('dbx.calendar.unit.week')}</option>
              </select>
            </label>}
            {(draft.type === 'calendar' || draft.type === 'timeline') && (
              <label>
                {t(draft.type === 'timeline' ? 'dbx.timeline.startProperty' : 'dbx.dateProperty')}
                <select
                  disabled={readOnly}
                  value={draft.dateProperty ?? ''}
                  onChange={(event) => patch({ dateProperty: event.target.value })}
                >
                  <option value="">{t('dbx.automatic')}</option>
                  {(draft.type === 'calendar' ? calendarDates : dates).map((property) => (
                    <option key={property.id} value={property.id}>
                      {property.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {draft.type === 'calendar' && (
              <button type="button" className="qdb-column-action" role="switch"
                aria-checked={draft.calendarShowWeekends !== false} disabled={readOnly || busy}
                onClick={() => void persistLayout({ calendarShowWeekends: draft.calendarShowWeekends === false })}>
                {t('dbx.calendar.showWeekends')}
                <span className="qdb-column-switch" aria-hidden="true" />
              </button>
            )}
            {draft.type === 'timeline' && (
              <>
                <label>
                  {t('dbx.timeline.endProperty')}
                  <select
                    aria-label={t('dbx.timeline.endProperty')}
                    disabled={readOnly}
                    value={draft.timelineEndProperty ?? ''}
                    onChange={(event) => patch({ timelineEndProperty: event.target.value })}
                  >
                    <option value="">{t('dbx.timeline.useRange')}</option>
                    {dates.map((property) => (
                      <option key={property.id} value={property.id}>
                        {property.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('dbx.timeline.loadLimit')}
                  <select
                    aria-label={t('dbx.timeline.loadLimit')}
                    disabled={readOnly}
                    value={draft.timelineLoadLimit ?? 100}
                    onChange={(event) => patch({ timelineLoadLimit: Number(event.target.value) })}
                  >
                    {TIMELINE_LOAD_LIMITS.map((limit) => (
                      <option key={limit} value={limit}>{limit}</option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </>
        )}
        {tab === 'timeline.tableColumns' && tableColumns.map((column, index) => {
          const property = properties.find((entry) => entry.id === column.propertyId);
          if (!property) return null;
          const width = timelineColumnWidth(column, property.type);
          const update = (change: Partial<typeof column>) =>
            patch({ timelineColumns: tableColumns.map((entry) =>
              entry.propertyId === column.propertyId ? { ...entry, ...change } : entry,
            ) });
          const move = (offset: number) => {
            const next = [...tableColumns];
            [next[index], next[index + offset]] = [next[index + offset], next[index]];
            patch({ timelineColumns: next });
          };
          return (
            <div className="qdb-property-rule" key={column.propertyId}>
              <label>
                <input
                  type="checkbox"
                  checked={column.visible}
                  disabled={readOnly}
                  onChange={(event) => update({ visible: event.target.checked })}
                />
                {property.name}
              </label>
              <input
                type="number"
                aria-label={t('dbx.columnWidth', { name: property.name })}
                min={60}
                max={1600}
                value={column.width ?? width}
                disabled={readOnly}
                onChange={(event) =>
                  update({ width: Math.max(60, Math.min(1600, Number(event.target.value) || width)) })
                }
              />
              <button type="button" aria-label={t('dbx.moveUp')} disabled={readOnly || !index} onClick={() => move(-1)}>
                <ArrowUp size={14} />
              </button>
              <button
                type="button"
                aria-label={t('dbx.moveDown')}
                disabled={readOnly || index === tableColumns.length - 1}
                onClick={() => move(1)}
              >
                <ArrowDown size={14} />
              </button>
            </div>
          );
        })}
        {directFilters && <TableFilterPanel {...directFilters} properties={valueProperties}
          choices={choices ?? {}} computedDates={computedDateProperties} picking={pickingFilter} onPick={setPickingFilter} />}
        {tab === 'filters' && !directFilters && (
          <>
            {!!draft.chartSlices?.length && (
              <div className="qdb-chart-saved-filter">
                <span>{t('dbx.chart.savedFilter')}</span>
                {!readOnly && (
                  <button type="button" onClick={() => patch({ chartSlices: [] })}>
                    {t('dbx.chart.clearSavedFilter')}
                  </button>
                )}
              </div>
            )}
            <DatabaseFilterSettings
              filters={draft.filters}
              mode={draft.filterMode}
              properties={valueProperties}
              computedDateProperties={computedDateProperties}
              choices={choices}
              onChange={(filters, filterMode) => patch({ filters, filterMode })}
            />
          </>
        )}
        {tab === 'sorts' && (
          <>
            {draftSorts.map((sort, index) => (
              <div className="qdb-rule" key={sort.propertyId}>
                <select
                  aria-label={t('dbx.sortProperty')}
                  value={sort.propertyId}
                  onChange={(event) =>
                    patch({
                      sorts: draftSorts.map((entry, at) =>
                        at === index ? { ...entry, propertyId: event.target.value } : entry,
                      ),
                    })
                  }
                >
                  {sortProperties
                    .filter(
                      (property) =>
                        property.id === sort.propertyId ||
                        !draftSorts.some((entry) => entry.propertyId === property.id),
                    )
                    .map((property) => (
                      <option key={property.id} value={property.id}>
                        {property.name}
                      </option>
                    ))}
                </select>
                <select
                  aria-label={t('dbx.direction')}
                  value={sort.direction}
                  onChange={(event) =>
                    patch({
                      sorts: draftSorts.map((entry, at) =>
                        at === index
                          ? { ...entry, direction: event.target.value as 'asc' | 'desc' }
                          : entry,
                      ),
                    })
                  }
                >
                  <option value="asc">{t('dbx.ascending')}</option>
                  <option value="desc">{t('dbx.descending')}</option>
                </select>
                <button
                  type="button"
                  aria-label={t('dbx.removeSort')}
                  onClick={() => patch({ sorts: draftSorts.filter((_, at) => at !== index) })}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            {draftSorts.length < sortProperties.length && (
              <button
                type="button"
                className="qdb-text-button"
                onClick={() =>
                  patch({
                    sorts: [
                      ...draftSorts,
                      {
                        propertyId: sortProperties.find(
                          (property) =>
                            !draftSorts.some((sort) => sort.propertyId === property.id),
                        )!.id,
                        direction: 'asc',
                      },
                    ],
                  })
                }
              >
                <Plus size={14} />
                {t('dbx.addSort')}
              </button>
            )}
          </>
        )}
        {tab === 'properties' &&
          draft.propertyOrder.map((id, index) => {
            const property = properties.find((property) => property.id === id);
            if (!property) return null;
            const move = (offset: number) => {
              const order = [...draft.propertyOrder];
              [order[index], order[index + offset]] = [order[index + offset], order[index]];
              patch({ propertyOrder: order });
            };
            return (
              <div className="qdb-property-rule" key={id}>
                <label>
                  <input
                    type="checkbox"
                    checked={!draft.hiddenProperties.includes(id)}
                    disabled={property.type === 'title'}
                    onChange={(event) =>
                      patch({
                        hiddenProperties: event.target.checked
                          ? draft.hiddenProperties.filter((key) => key !== id)
                          : [...draft.hiddenProperties, id],
                      })
                    }
                  />
                  {property.name}
                </label>
                <input
                  aria-label={t('dbx.columnWidth', { name: property.name })}
                  type="number"
                  min={60}
                  max={1600}
                  value={draft.widths[id] ?? (property.type === 'title' ? 280 : 180)}
                  onChange={(event) =>
                    patch({
                      widths: {
                        ...draft.widths,
                        [id]: Math.max(
                          60,
                          Math.min(
                            1600,
                            Number(event.target.value) || (property.type === 'title' ? 280 : 180),
                          ),
                        ),
                      },
                    })
                  }
                />
                {draft.type === 'table' && (
                  <select
                    aria-label={t('dbx.calculateProperty', { name: property.name })}
                    value={draft.aggregations?.[id] ?? ''}
                    onChange={(event) => {
                      const aggregations = { ...draft.aggregations };
                      if (event.target.value)
                        aggregations[id] = event.target.value as DbViewAggregation;
                      else delete aggregations[id];
                      patch({ aggregations });
                    }}
                  >
                    <option value="">{t('dbx.noCalculation')}</option>
                    {allowedCellAggregations(
                      property,
                      data.rows.map((row) => rowValue(data, row, property)),
                    ).map((operation) => (
                      <option key={operation} value={operation}>
                        {t(`dbx.property.aggregate.${operation}`)}
                      </option>
                    ))}
                  </select>
                )}
                {property.type === 'status' && draft.type !== 'calendar' && (
                  <select
                    aria-label={t('dbx.statusDisplay.label', { name: property.name })}
                    value={draft.statusDisplay?.[id] ?? 'label'}
                    onChange={(event) => {
                      const statusDisplay = { ...draft.statusDisplay };
                      if (event.target.value === 'checkbox') {
                        statusDisplay[id] = 'checkbox';
                      } else {
                        delete statusDisplay[id];
                      }
                      patch({ statusDisplay });
                    }}
                  >
                    <option value="label">{t('dbx.statusDisplay.optionLabel')}</option>
                    <option value="checkbox">{t('dbx.statusDisplay.checkbox')}</option>
                  </select>
                )}
                <button
                  type="button"
                  aria-label={t('dbx.moveUp')}
                  disabled={!index}
                  onClick={() => move(-1)}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  aria-label={t('dbx.moveDown')}
                  disabled={index === draft.propertyOrder.length - 1}
                  onClick={() => move(1)}
                >
                  <ArrowDown size={14} />
                </button>
              </div>
            );
          })}
        {tab === 'editProperties' && propertyManagement && (
          <DatabasePropertyManager {...propertyManagement} data={propertyManagement.currentData ?? data} />
        )}
        {adding && !choosing && !advanced && <button type="button" className="qdb-text-button"
          onClick={() => setAdvanced(true)}>{t('dbx.viewSettings')}</button>}
        {tab !== 'editProperties' && (error || invalidGroupRange) && (
          <p role="alert" className="qdb-error">
            {invalidGroupRange ? t('dbx.group.range.invalid') : error}
          </p>
        )}
      </section>
      {!choosing && initialQuestionCount > 0 && (
        <p className="qdb-form-start-description">{t('dbx.form.chooseInitialQuestions')}</p>
      )}
      {!choosing && !directFilters && (!directGroups || draft.groupSettings?.mode === 'numberRange') && (!overview || overviewChanged) && (tab === 'editProperties' || (tab === 'color.settings' && immediateColors) ? (
        <footer>
          <button type="button" onClick={onClose} disabled={busy}>{t('dbx.close')}</button>
        </footer>
      ) : (
        <footer data-form-question-choices={initialQuestionCount > 0 || undefined}>
          {onDelete && !readOnly && (
            <button
              type="button"
              className="qdb-danger"
              onClick={view.type === 'form' ? () => setConfirm(true) : () => void remove()}
              disabled={busy}
            >
              <Trash2 size={14} />
              {t(confirm && view.type !== 'form' ? 'dbx.confirmDeleteView' : 'dbx.deleteView')}
            </button>
          )}
          <button type="button" onClick={onClose} disabled={busy}>
            {t('dbx.cancel')}
          </button>
          {initialQuestionCount > 0 && <button
            type="button"
            disabled={busy || invalidGroupRange || !draft.name.trim()}
            onClick={() => void save({
              questions: properties.filter(({ type }) => type === 'title').map(({ id }) => ({ propertyId: id })),
              workspaceResponses: true,
            })}
          >
            {t('dbx.form.startFromScratch')}
          </button>}
          <button
            type="button"
            className="qdb-primary"
            disabled={busy || invalidGroupRange || !draft.name.trim()}
            onClick={() => void save()}
          >
            {initialQuestionCount > 0
              ? t(initialQuestionCount === 1 ? 'dbx.form.generateOneQuestion' : 'dbx.form.generateQuestions', { count: initialQuestionCount })
              : t(readOnly ? 'dbx.apply' : 'dbx.save')}
          </button>
        </footer>
      ))}
    </dialog>,
    document.body,
  );
  return <>
    {settingsDialog}
    {view.type === 'form' && confirm && onDelete && !readOnly && (
      <DatabaseViewActionDialog mode="deleteForm" label={view.name}
        onConfirm={async () => { await onDelete(); onClose(); }} onClose={() => setConfirm(false)} />
    )}
  </>;
}
