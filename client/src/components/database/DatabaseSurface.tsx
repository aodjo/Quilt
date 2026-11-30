import { useState, useRef, useId } from 'react';
import { ChevronLeft, ChevronRight, MoreHorizontal, Plus, Trash2, Copy } from 'lucide-react';
import type {
  DbViewAggregation,
  DbData,
  DbOption,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
} from '../../lib/api';
import { rowValue, visibleRows, viewProperties } from '../../lib/databaseView';
import { normalizeDatabase } from '../../../../worker/src/lib/database';
import { CellDisplay, CellEditor, type CellChoice } from './CellValue';
import { useI18n } from '../../i18n';
import './database.css';
import { TableGrid } from './TableGrid';
import type { TitleColumnActions } from './TitleColumnMenu';

interface Props {
  data: DbData;
  view: DbView;
  query?: string;
  readOnly: boolean;
  choices?: Record<string, CellChoice[]>;
  titleActions?: TitleColumnActions;
  onOpenRow?: (row: DbRow) => void;
  onUpdate?: (row: DbRow, property: DbProperty, value: DbValue) => void;
  onAdd?: (cells?: Record<string, DbValue>, mode?: 'inline' | 'page') => Promise<DbRow | undefined>;
  onProperty?: (property: DbProperty | 'new') => void;
  onDelete?: (row: DbRow) => void;
  onDuplicate?: (row: DbRow) => void;
  onAggregate?: (property: DbProperty, operation: DbViewAggregation | '') => void;
  onResize?: (property: DbProperty, width: number) => Promise<unknown>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  onUpload?: (files: File[]) => Promise<string[]>;
}
const propertyIcon = (type: string) =>
  (
    ({
      title: 'Aa',
      text: 'Aa',
      number: '#',
      select: '⌄',
      multi_select: '☷',
      status: '◉',
      date: '▦',
      checkbox: '☑',
      formula: '∑',
      relation: '↗',
      rollup: '∑',
      url: '↗',
      person: '♙',
      file: '↗',
    }) as Record<string, string>
  )[type] ?? '◷';
const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
function RowActions({ onDuplicate, onDelete }: { onDuplicate: () => void; onDelete: () => void }) {
  const { t } = useI18n(),
    id = useId(),
    button = useRef<HTMLButtonElement>(null),
    menu = useRef<HTMLDivElement>(null);
  return (
    <>
      <button
        type="button"
        className="qdb-row-actions"
        ref={button}
        popoverTarget={id}
        aria-label={t('dbx.rowActions')}
      >
        <MoreHorizontal size={16} />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        className="qdb-row-menu"
        onToggle={(event) => {
          if (!event.currentTarget.matches(':popover-open')) return;
          const rect = button.current!.getBoundingClientRect();
          event.currentTarget.style.top = `${Math.min(innerHeight - 90, rect.bottom + 4)}px`;
          event.currentTarget.style.left = `${Math.max(8, Math.min(innerWidth - 168, rect.right - 160))}px`;
        }}
      >
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            menu.current?.hidePopover();
            onDuplicate();
          }}
        >
          <Copy size={14} />
          {t('dbx.duplicate')}
        </button>
        <button
          type="button"
          role="menuitem"
          className="qdb-danger"
          onClick={() => {
            menu.current?.hidePopover();
            onDelete();
          }}
        >
          <Trash2 size={14} />
          {t('dbx.deleteRow')}
        </button>
      </div>
    </>
  );
}

export function DatabaseSurface({
  data,
  view,
  query = '',
  readOnly,
  choices = {},
  titleActions,
  onOpenRow,
  onUpdate,
  onAdd,
  onProperty,
  onDelete,
  onDuplicate,
  onAggregate,
  onResize,
  onCreateOption,
  onUpload,
}: Props) {
  const { t, locale } = useI18n();
  const [limit, setLimit] = useState(100),
    [month, setMonth] = useState(
      () => new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    );
  const rows = visibleRows(
      { ...data, relationOptions: { ...choices, ...data.relationOptions } },
      view,
      query,
    ),
    properties = viewProperties(data, view),
    title = data.schema.properties.find((property) => property.type === 'title')!;
  const rowTitle = (row: DbRow) => String(rowValue(data, row, title) ?? '') || t('common.untitled');
  const propertyChoices = (property: DbProperty) =>
    data.relationOptions?.[property.id] ?? choices[property.id] ?? [];
  const cell = (row: DbRow, property: DbProperty, editable = true) => (
    <CellEditor
      property={property}
      value={rowValue(data, row, property)}
      error={data.errors?.[row.id]?.[property.id]}
      choices={propertyChoices(property)}
      readOnly={readOnly || !editable}
      onUpload={onUpload}
      onChange={(value) => onUpdate?.(row, property, value)}
      onCreateOption={onCreateOption ? (name) => onCreateOption(property, name) : undefined}
    />
  );
  const actions = (row: DbRow) =>
    !readOnly && (
      <RowActions onDuplicate={() => onDuplicate?.(row)} onDelete={() => onDelete?.(row)} />
    );
  const card = (row: DbRow, draggable = false) => (
    <article
      className="qdb-card"
      key={row.id}
      draggable={draggable && !readOnly}
      onDragStart={(event) => {
        event.dataTransfer.setData('application/x-quilt-row', row.id);
        event.dataTransfer.effectAllowed = 'move';
      }}
    >
      <div className="qdb-card-heading">
        <button type="button" disabled={!onOpenRow} onClick={() => onOpenRow?.(row)}>
          {rowTitle(row)}
        </button>
        {actions(row)}
      </div>
      {properties
        .filter((property) => property.type !== 'title')
        .slice(0, 4)
        .map((property) => (
          <div className="qdb-card-property" key={property.id}>
            <span>{property.name}</span>
            <CellDisplay
              property={property}
              value={rowValue(data, row, property)}
              choices={propertyChoices(property)}
              error={data.errors?.[row.id]?.[property.id]}
            />
          </div>
        ))}
    </article>
  );
  const more = rows.length > limit && (
    <button
      type="button"
      className="qdb-load-more"
      onClick={() => setLimit((value) => value + 100)}
    >
      {t('dbx.loadMore', { count: rows.length - limit })}
    </button>
  );
  if (view.type === 'board') {
    const group =
      data.schema.properties.find((property) => property.id === view.groupBy) ??
      data.schema.properties.find((property) =>
        ['select', 'status', 'checkbox'].includes(property.type),
      );
    const groups =
      group?.type === 'checkbox'
        ? [
            { id: 'true', name: t('dbx.checked') },
            { id: 'false', name: t('dbx.unchecked') },
          ]
        : [...(group?.options ?? []), { id: '__empty', name: t('dbx.noGroup') }];
    return (
      <>
        <div className="qdb-board">
          {groups.map((option) => {
            const grouped = rows.filter((row) =>
              group
                ? group.type === 'checkbox'
                  ? String(!!row.cells[group.id]) === option.id
                  : (row.cells[group.id] || '__empty') === option.id
                : option.id === '__empty',
            );
            const value =
              option.id === '__empty'
                ? null
                : group?.type === 'checkbox'
                  ? option.id === 'true'
                  : option.id;
            return (
              <section
                className="qdb-board-column"
                key={option.id}
                aria-label={option.name}
                onDragOver={(event) => {
                  if (!readOnly && group) event.preventDefault();
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const row = data.rows.find(
                    (row) => row.id === event.dataTransfer.getData('application/x-quilt-row'),
                  );
                  if (row && group && !readOnly) onUpdate?.(row, group, value);
                }}
              >
                <header>
                  <span>{option.name}</span>
                  <small>{grouped.length}</small>
                  {!readOnly && (
                    <button
                      type="button"
                      aria-label={t('dbx.addInGroup', { name: option.name })}
                      onClick={() => onAdd?.(group ? { [group.id]: value } : {}, 'page')}
                    >
                      <Plus size={15} />
                    </button>
                  )}
                </header>
                {grouped.slice(0, limit).map((row) => card(row, !!group))}
              </section>
            );
          })}
        </div>
        {more}
      </>
    );
  }
  if (view.type === 'gallery')
    return (
      <>
        <div className="qdb-gallery">{rows.slice(0, limit).map((row) => card(row))}</div>
        {more}
        {!rows.length && <p className="qdb-empty">{t('dbx.noRows')}</p>}
      </>
    );
  if (view.type === 'list')
    return (
      <>
        <div className="qdb-list">
          {rows.slice(0, limit).map((row) => (
            <div className="qdb-list-row" key={row.id}>
              <button
                type="button"
                className="qdb-list-title"
                disabled={!onOpenRow}
                onClick={() => onOpenRow?.(row)}
              >
                {rowTitle(row)}
              </button>
              {properties
                .filter((property) => property.type !== 'title')
                .slice(0, 3)
                .map((property) => (
                  <div className="qdb-list-value" key={property.id}>
                    {cell(row, property, false)}
                  </div>
                ))}
              {actions(row)}
            </div>
          ))}
        </div>
        {more}
        {!rows.length && <p className="qdb-empty">{t('dbx.noRows')}</p>}
      </>
    );
  if (view.type === 'calendar') {
    const date =
      data.schema.properties.find((property) => property.id === view.dateProperty) ??
      data.schema.properties.find((property) =>
        ['date', 'created_time', 'last_edited_time'].includes(property.type),
      );
    const start = new Date(month.getFullYear(), month.getMonth(), 1 - ((month.getDay() + 6) % 7));
    const days = Array.from(
      { length: 42 },
      (_, index) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + index),
    );
    const rowDate = (row: DbRow) =>
      date ? String(rowValue(data, row, date) ?? '').slice(0, 10) : '';
    return (
      <div className="qdb-calendar">
        <header>
          <strong>
            {new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(month)}
          </strong>
          <button
            type="button"
            onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}
          >
            {t('dbx.today')}
          </button>
          <button
            type="button"
            aria-label={t('dbx.previousMonth')}
            onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            aria-label={t('dbx.nextMonth')}
            onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
          >
            <ChevronRight size={16} />
          </button>
        </header>
        {!date ? (
          <p className="qdb-empty">{t('dbx.chooseDateProperty')}</p>
        ) : (
          <>
            <div className="qdb-calendar-week">
              {days.slice(0, 7).map((day) => (
                <span key={dayKey(day)}>
                  {new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(day)}
                </span>
              ))}
            </div>
            <div className="qdb-calendar-grid">
              {days.map((day) => (
                <div
                  key={dayKey(day)}
                  className={`qdb-day${day.getMonth() !== month.getMonth() ? ' muted' : ''}${dayKey(day) === dayKey(new Date()) ? ' today' : ''}`}
                >
                  <header>
                    <span>{day.getDate()}</span>
                    {!readOnly && date.type === 'date' && (
                      <button
                        type="button"
                        aria-label={t('dbx.addOnDate', { date: dayKey(day) })}
                        onClick={() => onAdd?.({ [date.id]: dayKey(day) }, 'page')}
                      >
                        <Plus size={12} />
                      </button>
                    )}
                  </header>
                  {rows
                    .filter((row) => rowDate(row) === dayKey(day))
                    .map((row) => (
                      <button
                        type="button"
                        className="qdb-calendar-row"
                        disabled={!onOpenRow}
                        key={row.id}
                        onClick={() => onOpenRow?.(row)}
                      >
                        {rowTitle(row)}
                      </button>
                    ))}
                </div>
              ))}
            </div>
          </>
        )}
        {!!rows.filter((row) => !rowDate(row)).length && (
          <details className="qdb-unscheduled">
            <summary>
              {t('dbx.noDate')} ({rows.filter((row) => !rowDate(row)).length})
            </summary>
            {rows
              .filter((row) => !rowDate(row))
              .map((row) => (
                <button type="button" key={row.id} onClick={() => onOpenRow?.(row)}>
                  {rowTitle(row)}
                </button>
              ))}
          </details>
        )}
      </div>
    );
  }
  return (
    <>
      <TableGrid
        data={data}
        view={view}
        rows={rows.slice(0, limit)}
        summaryRows={rows}
        properties={properties}
        readOnly={readOnly}
        choices={propertyChoices}
        propertyIcon={propertyIcon}
        actions={actions}
        titleActions={titleActions}
        onOpenRow={onOpenRow}
        onUpdate={onUpdate}
        onProperty={onProperty}
        onAggregate={onAggregate}
        onResize={onResize}
        onCreateOption={onCreateOption}
        onUpload={onUpload}
        onAdd={
          onAdd
            ? async (cells) => {
                setLimit((value) => Math.max(value, rows.length + 1));
                return onAdd(cells, 'inline');
              }
            : undefined
        }
      />
      {more}
    </>
  );
}

export function DatabaseSnapshot({ content }: { content: string }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState(''),
    [query, setQuery] = useState('');
  let data: DbData;
  try {
    const raw = JSON.parse(content);
    data = {
      ...normalizeDatabase(raw),
      computed: raw.computed,
      errors: raw.errors,
      relationOptions: raw.relationOptions,
    };
  } catch {
    return <p role="alert">{t('db.loadFailed')}</p>;
  }
  const view =
    data.views.find((view) => view.id === selected) ??
    data.views.find((view) => view.id === data.defaultViewId) ??
    data.views[0];
  return (
    <section className="qdb-snapshot">
      <div className="qdb-toolbar">
        <div className="qdb-view-tabs">
          {data.views.map((view) => (
            <button
              type="button"
              key={view.id}
              aria-pressed={view.id === (selected || data.defaultViewId)}
              onClick={() => setSelected(view.id)}
            >
              {view.id === 'default' && view.name === 'Table' ? t('dbx.layout.table') : view.name}
            </button>
          ))}
        </div>
        <input
          aria-label={t('dbx.searchRows')}
          placeholder={t('dbx.searchRows')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <DatabaseSurface key={view.id} data={data} view={view} query={query} readOnly />
    </section>
  );
}
