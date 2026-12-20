import { useId, useRef, useState } from 'react';
import { ArrowLeft, ListFilter, Plus } from 'lucide-react';
import { dashboardFilterPropertyKey, dashboardWidgetProperties } from '../../../../worker/src/lib/database-dashboard';
import { DATABASE_FILTER_LIMIT, type DbDashboardFilter } from '../../../../worker/src/lib/database-types';
import { isCompleteDatabaseFilter } from '../../../../worker/src/lib/database-filter-match';
import type { DbData, DbProperty, DbView } from '../../lib/api';
import { newColumnFilter } from '../../lib/databaseColumnFilters';
import { propertyTypeIcon } from '../../lib/databaseCells';
import { computedDatabaseDateProperties } from '../../lib/databaseDateFilters';
import { normalizeSearch } from '../../lib/searchText';
import { useI18n } from '../../i18n';
import { ColumnFilterChip } from './ColumnFilterChip';
import { DatabasePropertyChoices } from './DatabasePropertyChoices';
import { positionPropertyPopover } from './propertyPopover';
import { useDatabaseChoices } from './useDatabaseChoices';
import type { CellChoice } from './CellValue';

export interface DashboardFilterSource {
  id?: string;
  data: DbData;
  views: DbView[];
}

export function DashboardFilterBar({ sources, databaseId, workspaceId, filters, changed, saving, onChange, onReset, onSave }: {
  sources: DashboardFilterSource[];
  databaseId?: string;
  workspaceId: string | null;
  filters: DbDashboardFilter[];
  changed: boolean;
  saving: boolean;
  onChange: (filters: DbDashboardFilter[]) => void;
  onReset: () => void;
  onSave?: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [shared, setShared] = useState(false);
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState<{ id: string; request: string }>();
  const sourceProperties = sources.map((source) => ({
    ...source,
    computedDates: computedDatabaseDateProperties(source.data),
    properties: [...new Map(source.views.flatMap((view) => dashboardWidgetProperties(source.data, view))
      .map((property) => [property.id, property])).values()],
  }));
  const sharedByKey = new Map<string, { property: DbProperty; sources: Set<string | undefined>; computedDate: boolean }>();
  for (const { id, properties, computedDates } of sourceProperties) {
    for (const property of properties) {
      const key = dashboardFilterPropertyKey(property);
      const entry = sharedByKey.get(key) ?? {
        property: { ...property, id: encodeURIComponent(key), options: [] }, sources: new Set(), computedDate: true,
      };
      entry.sources.add(id);
      entry.computedDate &&= computedDates.has(property.id);
      for (const option of property.options ?? []) {
        if (!entry.property.options!.some(({ name }) => normalizeSearch(name) === normalizeSearch(option.name)))
          entry.property.options!.push({ ...option, id: option.name });
      }
      sharedByKey.set(key, entry);
    }
  }
  const sharedOptions = [...sharedByKey.values()].filter(({ sources }) => sources.size > 1).map(({ property }) => property);
  const peopleProperty: DbProperty = { id: 'dashboard_people', type: 'person', name: '' };
  const personType = (type: DbProperty['type']) => ['person', 'created_by', 'last_edited_by'].includes(type);
  const needsPeople = sourceProperties.some(({ properties }) => properties.some(({ type }) => personType(type)));
  const people = useDatabaseChoices({ schema: { properties: [peopleProperty] } }, needsPeople ? workspaceId : null)[peopleProperty.id];
  const propertyName = (filter: DbDashboardFilter) => ({ name: filter.propertyName, type: filter.propertyType });
  const optionChoices = (filter: DbDashboardFilter, source?: DashboardFilterSource): CellChoice[] | undefined => {
    if (personType(filter.propertyType)) return people;
    if (filter.propertyType !== 'relation') return;
    if (source) return source.data.relationOptions?.[filter.condition.propertyId] ?? [];
    const key = dashboardFilterPropertyKey(propertyName(filter));
    const options = sourceProperties.flatMap(({ properties, data }) => properties.filter((property) =>
      dashboardFilterPropertyKey(property) === key).flatMap(({ id }) => data.relationOptions?.[id] ?? []));
    return [...new Map(options.map((option) => [option.id, option])).values()];
  };
  const add = (property: DbProperty, shared: boolean, sourceId?: string, computedDate = false) => {
    const condition = newColumnFilter(shared ? { ...property, id: 'shared' } : property, computedDate);
    onChange([...filters, { scope: shared ? 'shared' : 'source', sourceId,
      propertyName: property.name, propertyType: property.type, condition }]);
    setChoice({ id: condition.id, request: crypto.randomUUID() });
    popup.current?.hidePopover();
  };
  const closePicker = () => { setOpen(false); setShared(false); setQuery(''); };
  const term = normalizeSearch(query);
  const count = filters.filter(({ condition }) => isCompleteDatabaseFilter(condition)).length;
  return <div className="qdb-dashboard-filters">
    <button type="button" ref={trigger} className="qdb-tool-icon" data-database-tool="filters"
      data-active={!!count || undefined} aria-label={t('dbx.filters')} title={t('dbx.filters')} aria-expanded={open}
      aria-controls={id} aria-haspopup="dialog" popoverTarget={id} disabled={!sourceProperties.length || filters.length >= DATABASE_FILTER_LIMIT}>
      <ListFilter size={16} aria-hidden="true" />
    </button>
    <div ref={popup} id={id} className="qdb-property-popover qdb-dashboard-filter-picker" popover="auto" role="dialog"
      aria-label={t('dbx.header.chooseFilterProperty')}
      onBeforeToggle={(event) => {
        if (event.newState === 'open' && trigger.current) positionPropertyPopover(event.currentTarget, trigger.current);
      }}
      onToggle={(event) => {
        if (event.newState === 'closed') closePicker();
        else { setOpen(true); requestAnimationFrame(() => search.current?.focus({ preventScroll: true })); }
      }}>
      {open && (shared ? <>
        <button type="button" className="qdb-filter-picker-advanced" onClick={() => {
          setShared(false); requestAnimationFrame(() => search.current?.focus({ preventScroll: true }));
        }}><ArrowLeft size={14} aria-hidden="true" />{t('dbx.dashboard.filterMultiple')}</button>
        <DatabasePropertyChoices label={t('dbx.header.chooseFilterProperty')} listLabel={t('dbx.dashboard.filterMultiple')}
          properties={sharedOptions} onSelect={(property) => add(property, true, undefined,
            sharedByKey.get(dashboardFilterPropertyKey(property))?.computedDate)} />
        {!sharedOptions.length && <p role="status">{t('dbx.dashboard.noSharedProperties')}</p>}
      </> : <>
        <input type="search" ref={search} aria-label={t('dbx.header.chooseFilterProperty')}
          placeholder={t('dbx.header.chooseFilterProperty')} value={query} onChange={(event) => setQuery(event.target.value)} />
        {sourceProperties.map(({ id, data, views, properties, computedDates }) => {
          const matching = properties.filter(({ name }) => normalizeSearch(name).includes(term));
          return matching.length > 0 && <div className="qdb-property-choices" key={id ?? 'local'}
            role="group" aria-label={data.title || t('common.untitled')}>
            <div className="qdb-dashboard-filter-source">{data.title || t('common.untitled')}
              <span>{t(views.length === 1 ? 'dbx.dashboard.oneView' : 'dbx.dashboard.viewCount', { count: views.length })}</span></div>
            {matching.map((property) => <button key={property.id} type="button"
              onClick={() => add(property, false, id, computedDates.has(property.id))}>
              <span aria-hidden="true">{property.icon || propertyTypeIcon(property.type)}</span>{property.name}
            </button>)}
          </div>;
        })}
        {sourceProperties.length > 1 && <button type="button" className="qdb-filter-picker-advanced" onClick={() => setShared(true)}>
          <Plus size={14} aria-hidden="true" />{t('dbx.dashboard.filterMultiple')}
        </button>}
      </>)}
    </div>
    {filters.map((filter) => {
      const { condition } = filter;
      const source = filter.scope === 'source'
        ? sourceProperties.find(({ id }) => (id ?? databaseId) === (filter.sourceId ?? databaseId)) : undefined;
      const sharedEntry = filter.scope === 'shared' ? sharedByKey.get(dashboardFilterPropertyKey(propertyName(filter))) : undefined;
      const property = source?.properties.find(({ id }) => id === condition.propertyId) ?? sharedEntry?.property ??
        { id: condition.propertyId, ...propertyName(filter) };
      return <ColumnFilterChip key={condition.id} filter={condition} property={property}
        choices={optionChoices(filter, source)} computedDate={source?.computedDates.has(condition.propertyId) ?? sharedEntry?.computedDate}
        openRequest={choice?.id === condition.id ? choice.request : undefined}
        onChange={(condition) => onChange(filters.map((item) => item.condition.id === condition.id ? { ...filter, condition } : item))}
        onRemove={() => onChange(filters.filter((item) => item.condition.id !== condition.id))} />;
    })}
    {changed && <div className="qdb-quick-view-actions">
      <button type="button" className="qdb-text-button" disabled={saving} onClick={onReset}>{t('dbx.header.resetView')}</button>
      {onSave && <button type="button" className="qdb-text-button" disabled={saving || count !== filters.length} onClick={onSave}>
        {t('dbx.header.saveForEveryone')}
      </button>}
    </div>}
  </div>;
}
