import { ArrowDownUp } from 'lucide-react';
import { isFilterGroup } from '../../../../worker/src/lib/database-filters';
import type { DbFilterExpression } from '../../../../worker/src/lib/database-types';
import type { DbFilter, DbProperty, DbSort } from '../../lib/api';
import { useI18n } from '../../i18n';
import { ColumnFilterChip } from './ColumnFilterChip';
import type { CellChoice } from './CellValue';

export function ColumnQuickSettings({ filters, sorts, properties, computedDates, choices, openFilter,
  changed, saving, onFilter, onRemoveFilter, onSortSettings, onReset, onSave }: {
  filters: DbFilterExpression[];
  sorts?: DbSort[];
  properties: DbProperty[];
  computedDates: ReadonlySet<string>;
  choices: Record<string, CellChoice[]>;
  openFilter?: { filterId: string; request: string };
  changed: boolean;
  saving: boolean;
  onFilter: (filter: DbFilter) => void;
  onRemoveFilter: (id: string) => void;
  onSortSettings: () => void;
  onReset: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const byId = new Map(properties.map((property) => [property.id, property]));
  return (
    <>
      {filters.map((filter) => {
        if (isFilterGroup(filter)) return null;
        const property = byId.get(filter.propertyId);
        if (!property) return null;
        const columnChoices = ['relation', 'person', 'created_by', 'last_edited_by'].includes(property.type)
          ? choices[property.id] ?? [] : undefined;
        return (
          <ColumnFilterChip key={filter.id} filter={filter} property={property} choices={columnChoices}
            computedDate={computedDates.has(property.id)} openRequest={openFilter && openFilter.filterId === filter.id ? openFilter.request : undefined}
            onChange={onFilter} onRemove={() => onRemoveFilter(filter.id)} />
        );
      })}
      {sorts?.map(({ propertyId, direction }) => {
        const property = byId.get(propertyId);
        return property && <button type="button" key={propertyId} className="qdb-quick-filter-chip" onClick={onSortSettings}>
          <ArrowDownUp size={13} aria-hidden="true" /> {property.name}
          <span>{t(direction === 'asc' ? 'dbx.ascending' : 'dbx.descending')}</span>
        </button>;
      })}
      {changed && (
        <div className="qdb-quick-view-actions">
          <button type="button" className="qdb-text-button" disabled={saving} onClick={onReset}>
            {t('dbx.header.resetView')}
          </button>
          <button type="button" className="qdb-text-button" disabled={saving} onClick={onSave}>
            {t('dbx.header.saveForEveryone')}
          </button>
        </div>
      )}
    </>
  );
}
