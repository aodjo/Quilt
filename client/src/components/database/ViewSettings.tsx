import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, ArrowUp, ArrowDown, Trash2 } from 'lucide-react';
import type { DbData, DbView, DbFilter, DbAggregation } from '../../lib/api';
import { useI18n } from '../../i18n';
import { allowedCellAggregations } from '../../lib/databaseCells';
import { rowValue } from '../../lib/databaseView';

const LAYOUTS: DbView['type'][] = ['table', 'board', 'gallery', 'list', 'calendar'];
const OPERATORS: DbFilter['operator'][] = [
  'contains',
  'not_contains',
  'equals',
  'not_equals',
  'is_empty',
  'is_not_empty',
  'gt',
  'gte',
  'lt',
  'lte',
  'before',
  'after',
  'is_checked',
  'is_unchecked',
];
export function ViewSettings({
  data,
  view,
  creating = false,
  initialTab = 'layout',
  filterPropertyId,
  readOnly = false,
  onSave,
  onDelete,
  onClose,
}: {
  data: DbData;
  view: DbView;
  creating?: boolean;
  initialTab?: string;
  filterPropertyId?: string;
  readOnly?: boolean;
  onSave: (view: DbView) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<DbView>(() => {
    const draft = structuredClone(view);
    if (
      filterPropertyId &&
      !draft.filters.some((filter) => filter.propertyId === filterPropertyId)
    ) {
      draft.filters.push({
        id: crypto.randomUUID(),
        propertyId: filterPropertyId,
        operator: 'contains',
        value: '',
      });
    }
    return draft;
  });
  const [tab, setTab] = useState(initialTab),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [confirm, setConfirm] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null),
    origin = useRef(document.activeElement as HTMLElement | null);
  const properties = data.schema.properties;
  const patch = (fields: Partial<DbView>) => setDraft((current) => ({ ...current, ...fields }));
  useEffect(() => {
    const element = dialog.current!;
    const previous = origin.current;
    element.showModal();
    return () => {
      element.close();
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await onSave(draft);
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
  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-settings"
      aria-label={t(creating ? 'dbx.newView' : 'dbx.viewSettings')}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header>
        <h2>{t(creating ? 'dbx.newView' : 'dbx.viewSettings')}</h2>
        <button type="button" aria-label={t('dbx.close')} onClick={onClose} disabled={busy}>
          <X size={18} />
        </button>
      </header>
      <nav aria-label={t('dbx.viewSettings')}>
        {['layout', 'filters', 'sorts', 'properties'].map((name) => (
          <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
            {t(`dbx.${name}`)}
          </button>
        ))}
      </nav>
      <section className="qdb-settings-content">
        {tab === 'layout' && (
          <>
            <label>
              {t('dbx.viewName')}
              <input
                value={draft.name}
                disabled={readOnly}
                onChange={(event) => patch({ name: event.target.value })}
                autoFocus
              />
            </label>
            <div className="qdb-layout-grid">
              {LAYOUTS.map((type) => (
                <button
                  type="button"
                  key={type}
                  disabled={readOnly}
                  aria-pressed={draft.type === type}
                  onClick={() => patch({ type })}
                >
                  {t(`dbx.layout.${type}`)}
                </button>
              ))}
            </div>
            {draft.type === 'board' && (
              <label>
                {t('dbx.groupBy')}
                <select
                  value={draft.groupBy ?? ''}
                  onChange={(event) => patch({ groupBy: event.target.value || undefined })}
                >
                  <option value="">{t('dbx.automatic')}</option>
                  {properties
                    .filter((property) => ['select', 'status', 'checkbox'].includes(property.type))
                    .map((property) => (
                      <option key={property.id} value={property.id}>
                        {property.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {draft.type === 'calendar' && (
              <label>
                {t('dbx.dateProperty')}
                <select
                  value={draft.dateProperty ?? ''}
                  onChange={(event) => patch({ dateProperty: event.target.value || undefined })}
                >
                  <option value="">{t('dbx.automatic')}</option>
                  {properties
                    .filter((property) =>
                      ['date', 'created_time', 'last_edited_time'].includes(property.type),
                    )
                    .map((property) => (
                      <option key={property.id} value={property.id}>
                        {property.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
          </>
        )}
        {tab === 'filters' && (
          <>
            <label>
              {t('dbx.match')}
              <select
                value={draft.filterMode}
                onChange={(event) => patch({ filterMode: event.target.value as 'and' | 'or' })}
              >
                <option value="and">{t('dbx.matchAll')}</option>
                <option value="or">{t('dbx.matchAny')}</option>
              </select>
            </label>
            {draft.filters.map((filter, index) => {
              const property = properties.find((property) => property.id === filter.propertyId)!;
              const update = (fields: Partial<DbFilter>) =>
                patch({
                  filters: draft.filters.map((entry, at) =>
                    at === index ? { ...entry, ...fields } : entry,
                  ),
                });
              return (
                <div className="qdb-rule" key={filter.id}>
                  <select
                    aria-label={t('dbx.filterProperty')}
                    value={filter.propertyId}
                    onChange={(event) => update({ propertyId: event.target.value, value: '' })}
                  >
                    {properties.map((property) => (
                      <option key={property.id} value={property.id}>
                        {property.name}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={t('dbx.condition')}
                    value={filter.operator}
                    onChange={(event) =>
                      update({ operator: event.target.value as DbFilter['operator'] })
                    }
                  >
                    {OPERATORS.map((operator) => (
                      <option key={operator} value={operator}>
                        {t(`dbx.operator.${operator}`)}
                      </option>
                    ))}
                  </select>
                  {!['is_empty', 'is_not_empty', 'is_checked', 'is_unchecked'].includes(
                    filter.operator,
                  ) &&
                    (property.options?.length ? (
                      <select
                        aria-label={t('dbx.filterValue')}
                        value={String(filter.value ?? '')}
                        onChange={(event) => update({ value: event.target.value })}
                      >
                        <option value="">{t('dbx.choose')}</option>
                        {property.options.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        aria-label={t('dbx.filterValue')}
                        type={['before', 'after'].includes(filter.operator) ? 'date' : 'text'}
                        value={String(filter.value ?? '')}
                        onChange={(event) => update({ value: event.target.value })}
                      />
                    ))}
                  <button
                    type="button"
                    aria-label={t('dbx.removeFilter')}
                    onClick={() =>
                      patch({ filters: draft.filters.filter((entry) => entry.id !== filter.id) })
                    }
                  >
                    <X size={14} />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className="qdb-text-button"
              onClick={() =>
                patch({
                  filters: [
                    ...draft.filters,
                    {
                      id: crypto.randomUUID(),
                      propertyId: properties[0].id,
                      operator: 'contains',
                      value: '',
                    },
                  ],
                })
              }
            >
              <Plus size={14} />
              {t('dbx.addFilter')}
            </button>
          </>
        )}
        {tab === 'sorts' && (
          <>
            {draft.sorts.map((sort, index) => (
              <div className="qdb-rule" key={sort.propertyId}>
                <select
                  aria-label={t('dbx.sortProperty')}
                  value={sort.propertyId}
                  onChange={(event) =>
                    patch({
                      sorts: draft.sorts.map((entry, at) =>
                        at === index ? { ...entry, propertyId: event.target.value } : entry,
                      ),
                    })
                  }
                >
                  {properties
                    .filter(
                      (property) =>
                        property.id === sort.propertyId ||
                        !draft.sorts.some((entry) => entry.propertyId === property.id),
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
                      sorts: draft.sorts.map((entry, at) =>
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
                  onClick={() => patch({ sorts: draft.sorts.filter((_, at) => at !== index) })}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            {draft.sorts.length < properties.length && (
              <button
                type="button"
                className="qdb-text-button"
                onClick={() =>
                  patch({
                    sorts: [
                      ...draft.sorts,
                      {
                        propertyId: properties.find(
                          (property) =>
                            !draft.sorts.some((sort) => sort.propertyId === property.id),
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
                        aggregations[id] = event.target.value as DbAggregation;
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
        {error && (
          <p role="alert" className="qdb-error">
            {error}
          </p>
        )}
      </section>
      <footer>
        {onDelete && !readOnly && (
          <button
            type="button"
            className="qdb-danger"
            onClick={() => void remove()}
            disabled={busy}
          >
            <Trash2 size={14} />
            {t(confirm ? 'dbx.confirmDeleteView' : 'dbx.deleteView')}
          </button>
        )}
        <button type="button" onClick={onClose} disabled={busy}>
          {t('dbx.cancel')}
        </button>
        <button
          type="button"
          className="qdb-primary"
          disabled={busy || !draft.name.trim()}
          onClick={() => void save()}
        >
          {t(readOnly ? 'dbx.apply' : 'dbx.save')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
