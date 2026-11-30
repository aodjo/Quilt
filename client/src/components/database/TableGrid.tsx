import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Plus } from 'lucide-react';
import type {
  DbViewAggregation,
  DbData,
  DbOption,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
} from '../../lib/api';
import { aggregate, rowValue, valueText } from '../../lib/databaseView';
import { allowedCellAggregations } from '../../lib/databaseCells';
import { CellEditor, type CellChoice } from './CellValue';
import { useI18n } from '../../i18n';
import { TitleColumnMenu, type TitleColumnActions } from './TitleColumnMenu';

interface Props {
  data: DbData;
  view: DbView;
  rows: DbRow[];
  summaryRows: DbRow[];
  properties: DbProperty[];
  readOnly: boolean;
  choices: (property: DbProperty) => CellChoice[];
  propertyIcon: (type: string) => string;
  actions: (row: DbRow) => ReactNode;
  titleActions?: TitleColumnActions;
  onOpenRow?: (row: DbRow) => void;
  onUpdate?: (row: DbRow, property: DbProperty, value: DbValue) => void;
  onAdd?: () => Promise<DbRow | undefined>;
  onProperty?: (property: DbProperty | 'new') => void;
  onAggregate?: (property: DbProperty, operation: DbViewAggregation | '') => void;
  onResize?: (property: DbProperty, width: number) => Promise<unknown>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  onUpload?: (files: File[]) => Promise<string[]>;
}
interface Position {
  rowId: string;
  propertyId: string;
}
const derived = new Set([
  'formula',
  'rollup',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const plain = new Set(['title', 'text', 'number', 'url', 'email', 'phone_number']);
const same = (left: Position | null, right: Position) =>
  left?.rowId === right.rowId && left.propertyId === right.propertyId;
const cellKey = (position: Position) => `${position.rowId}:${position.propertyId}`;
const widthFor = (view: DbView, property: DbProperty) =>
  view.widths[property.id] ?? (property.type === 'title' ? 280 : 180);

function Summary({
  property,
  values,
  operation,
  onChange,
  compactCount,
}: {
  property: DbProperty;
  values: DbValue[];
  operation?: DbViewAggregation;
  compactCount?: boolean;
  onChange?: (operation: DbViewAggregation | '') => void;
}) {
  const { t, locale } = useI18n(),
    menu = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const operations = allowedCellAggregations(property, values),
    value = operation ? aggregate(values, operation) : null;
  const label = operation ? t(`dbx.property.aggregate.${operation}`) : t('dbx.calculate');
  const formatted =
    value === null
      ? ''
      : operation?.startsWith('percent_')
        ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(Number(value))}%`
        : compactCount && operation?.startsWith('count') && typeof value === 'number' && value > 99
          ? '99+'
          : typeof value === 'number'
            ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)
            : ['earliest_date', 'latest_date'].includes(operation ?? '')
              ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(
                  new Date(String(value)),
                )
              : String(value);
  const id = useId();
  return (
    <div className={`qdb-summary${operation ? ' has-calculation' : ''}`}>
      {onChange ? (
        <>
          <button
            ref={trigger}
            type="button"
            aria-label={t('dbx.calculateProperty', { name: property.name })}
            popoverTarget={id}
          >
            {label}
            {formatted && <strong>{formatted}</strong>}
          </button>
          <div
            ref={menu}
            id={id}
            popover="auto"
            className="qdb-summary-menu"
            role="menu"
            aria-label={t('dbx.calculateProperty', { name: property.name })}
            onKeyDown={(event) => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const buttons = [
                  ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button'),
                ],
                index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? buttons.length - 1
                    : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) %
                      buttons.length;
              buttons[next]?.focus();
            }}
            onToggle={(event) => {
              if (!event.currentTarget.matches(':popover-open')) return;
              const rect = trigger.current!.getBoundingClientRect();
              event.currentTarget.style.left = `${Math.max(8, Math.min(innerWidth - 220, rect.left))}px`;
              event.currentTarget.style.top = `${Math.max(8, Math.min(innerHeight - event.currentTarget.offsetHeight - 8, rect.bottom + 4))}px`;
            }}
          >
            {(['', ...operations] as const).map((item) => (
              <button
                key={item}
                type="button"
                role="menuitemradio"
                aria-checked={(operation ?? '') === item}
                onClick={() => {
                  onChange(item);
                  menu.current?.hidePopover();
                  trigger.current?.focus();
                }}
              >
                {item ? t(`dbx.property.aggregate.${item}`) : t('dbx.noCalculation')}
              </button>
            ))}
          </div>
        </>
      ) : (
        operation && (
          <span>
            {label} <strong>{formatted}</strong>
          </span>
        )
      )}
    </div>
  );
}

export function TableGrid({
  data,
  view,
  rows: visible,
  summaryRows,
  properties,
  readOnly,
  choices,
  propertyIcon,
  actions,
  titleActions,
  onOpenRow,
  onUpdate,
  onAdd,
  onProperty,
  onAggregate,
  onResize,
  onCreateOption,
  onUpload,
}: Props) {
  const { t, locale } = useI18n(),
    [selected, setSelected] = useState<Position | null>(null),
    [editing, setEditing] = useState(false),
    [seed, setSeed] = useState<string | undefined>();
  const [widths, setWidths] = useState<Record<string, number>>({}),
    [adding, setAdding] = useState(false);
  const grid = useRef<HTMLTableElement>(null),
    cells = useRef(new Map<string, HTMLTableCellElement>()),
    selection = useRef<Position | null>(null),
    writing = useRef(false);
  const resizing = useRef<(() => void) | null>(null),
    addingLock = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollWidth, setScrollWidth] = useState(0);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const groupProperty = data.schema.properties.find((property) => property.id === view.groupBy);
  const groups = new Map<string, DbRow[]>();
  if (groupProperty) {
    for (const row of visible) {
      const label = valueText(data, groupProperty, rowValue(data, row, groupProperty));
      const group = groups.get(label);
      if (group) group.push(row);
      else groups.set(label, [row]);
    }
  }
  const sortedGroups = [...groups].sort(([a], [b]) => {
    if (!a || !b) return a ? -1 : b ? 1 : 0;
    return a.localeCompare(b, locale, { numeric: true, sensitivity: 'base' });
  });
  const groupStarts = new Map<string, { label: string; count: number; hidden: boolean }>();
  if (groupProperty)
    for (const [label, group] of groups) {
      groupStarts.set(group[0].id, {
        label,
        count: group.length,
        hidden: collapsed.includes(label),
      });
    }
  const groupedRows = groupProperty
    ? sortedGroups.flatMap(([label, group]) =>
        collapsed.includes(label) ? group.slice(0, 1) : group,
      )
    : visible;
  const rows = groupedRows.filter((row) => !groupStarts.get(row.id)?.hidden);
  const columnWidth = (property: DbProperty) => widths[property.id] ?? widthFor(view, property);
  const frozenIndex = properties.findIndex((property) => property.id === view.frozenThrough);
  const offsets = [0];
  for (const property of properties)
    offsets.push(offsets[offsets.length - 1] + columnWidth(property));
  const canFreeze = (index: number, width: number) => offsets[index + 1] + 100 <= width;
  const sticky = (index: number): CSSProperties | undefined =>
    index <= frozenIndex && canFreeze(frozenIndex, scrollWidth)
      ? { left: offsets[index] }
      : undefined;
  useEffect(() => () => resizing.current?.(), []);
  useEffect(() => {
    const element = scroller.current!;
    const observer = new ResizeObserver(() => setScrollWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const focus = (position: Position) =>
    requestAnimationFrame(() => {
      if (same(selection.current, position) && !writing.current)
        cells.current.get(cellKey(position))?.focus({ preventScroll: true });
    });
  const select = (position: Position, edit = false, initial?: string) => {
    selection.current = position;
    writing.current = edit;
    setSelected(position);
    setEditing(edit);
    setSeed(initial);
    if (!edit) focus(position);
  };
  const navigate = (position: Position, direction: 'next' | 'previous' | 'down' | 'up') => {
    let row = rows.findIndex((row) => row.id === position.rowId),
      column = properties.findIndex((property) => property.id === position.propertyId);
    if (row < 0 || column < 0) return;
    if (direction === 'down' || direction === 'up')
      row = Math.max(0, Math.min(rows.length - 1, row + (direction === 'down' ? 1 : -1)));
    else {
      column += direction === 'next' ? 1 : -1;
      if (column >= properties.length) {
        row++;
        column = 0;
      }
      if (column < 0) {
        row--;
        column = properties.length - 1;
      }
      if (row < 0 || row >= rows.length) {
        writing.current = false;
        setEditing(false);
        grid.current
          ?.querySelector<HTMLElement>(row < 0 ? 'thead button' : '.qdb-add-row')
          ?.focus();
        return;
      }
    }
    select({ rowId: rows[row].id, propertyId: properties[column].id });
    requestAnimationFrame(() =>
      cells.current
        .get(cellKey({ rowId: rows[row].id, propertyId: properties[column].id }))
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' }),
    );
  };
  const resize = (property: DbProperty, width: number) => {
    const clamped = Math.max(60, Math.min(1600, width));
    setWidths((current) => ({ ...current, [property.id]: clamped }));
    void onResize?.(property, clamped)
      .catch(() => {})
      .finally(() =>
        setWidths((current) => {
          const next = { ...current };
          delete next[property.id];
          return next;
        }),
      );
  };
  const add = async () => {
    if (!onAdd || addingLock.current) return;
    addingLock.current = true;
    setAdding(true);
    try {
      const row = await onAdd();
      const title = properties.find((property) => property.type === 'title');
      if (row && title) select({ rowId: row.id, propertyId: title.id }, true);
    } finally {
      addingLock.current = false;
      setAdding(false);
    }
  };
  const validSelection =
    selected &&
    rows.some((row) => row.id === selected.rowId) &&
    properties.some((property) => property.id === selected.propertyId)
      ? selected
      : null;
  return (
    <div ref={scroller} className="qdb-table-scroll">
      <table
        ref={grid}
        className="qdb-table"
        role="grid"
        aria-label={data.title || t('dbx.layout.table')}
        aria-rowcount={rows.length + groups.size + 1}
        aria-colcount={properties.length}
        style={{
          width: properties.reduce(
            (sum, property) => sum + (widths[property.id] ?? widthFor(view, property)),
            readOnly ? 44 : 84,
          ),
        }}
      >
        <colgroup>
          {properties.map((property) => (
            <col
              key={property.id}
              style={{ width: widths[property.id] ?? widthFor(view, property) }}
            />
          ))}
          {!readOnly && <col style={{ width: 40 }} />}
          <col />
        </colgroup>
        <thead>
          <tr>
            {properties.map((property, index) => (
              <th
                key={property.id}
                scope="col"
                className={sticky(index) ? 'qdb-frozen-column' : undefined}
                style={sticky(index)}
              >
                {property.type === 'title' && titleActions && !readOnly ? (
                  <TitleColumnMenu
                    property={property}
                    view={view}
                    actions={titleActions}
                    calculations={allowedCellAggregations(
                      property,
                      summaryRows.map((row) => rowValue(data, row, property)),
                    )}
                    canFreeze={() => canFreeze(index, scroller.current?.clientWidth ?? 0)}
                  />
                ) : (
                  <button
                    type="button"
                    disabled={readOnly}
                    onClick={() => onProperty?.(property)}
                    aria-label={t('dbx.editProperty', { name: property.name })}
                  >
                    <span className="qdb-property-icon">
                      {property.icon || propertyIcon(property.type)}
                    </span>
                    <span>{property.name}</span>
                  </button>
                )}
                {!readOnly && onResize && (
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={t('dbx.columnWidth', { name: property.name })}
                    aria-valuenow={widths[property.id] ?? widthFor(view, property)}
                    aria-valuemin={60}
                    aria-valuemax={1600}
                    tabIndex={0}
                    className="qdb-column-resize"
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      resize(property, property.type === 'title' ? 280 : 180);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                      event.preventDefault();
                      event.stopPropagation();
                      resize(
                        property,
                        (widths[property.id] ?? widthFor(view, property)) +
                          (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 40 : 10),
                      );
                    }}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      resizing.current?.();
                      const start = event.clientX,
                        width = widths[property.id] ?? widthFor(view, property),
                        oldCursor = document.body.style.cursor,
                        oldSelect = document.body.style.userSelect;
                      let latest = width;
                      document.body.style.cursor = 'col-resize';
                      document.body.style.userSelect = 'none';
                      const move = (event: PointerEvent) => {
                        latest = Math.max(60, Math.min(1600, width + event.clientX - start));
                        setWidths((current) => ({ ...current, [property.id]: latest }));
                      };
                      const cleanup = () => {
                        window.removeEventListener('pointermove', move);
                        window.removeEventListener('pointerup', up);
                        window.removeEventListener('pointercancel', cancel);
                        document.body.style.cursor = oldCursor;
                        document.body.style.userSelect = oldSelect;
                        resizing.current = null;
                      };
                      const up = () => {
                          cleanup();
                          resize(property, latest);
                        },
                        cancel = () => {
                          cleanup();
                          setWidths((current) => {
                            const next = { ...current };
                            delete next[property.id];
                            return next;
                          });
                        };
                      resizing.current = cleanup;
                      window.addEventListener('pointermove', move);
                      window.addEventListener('pointerup', up, { once: true });
                      window.addEventListener('pointercancel', cancel, { once: true });
                    }}
                  />
                )}
              </th>
            ))}
            {!readOnly && (
              <th className="qdb-action-column">
                {onProperty && (
                  <button
                    type="button"
                    className="qdb-add-property"
                    aria-label={t('dbx.addProperty')}
                    onClick={() => onProperty('new')}
                  >
                    <Plus size={16} />
                  </button>
                )}
              </th>
            )}
            <th className="qdb-table-spacer" />
          </tr>
        </thead>
        <tbody>
          {groupedRows.map((row) => {
            const group = groupStarts.get(row.id);
            return (
              <Fragment key={row.id}>
                {group && (
                  <tr className="qdb-group-row">
                    <td colSpan={properties.length + (readOnly ? 1 : 2)}>
                      <button
                        type="button"
                        aria-expanded={!group.hidden}
                        onClick={() =>
                          setCollapsed((current) =>
                            group.hidden
                              ? current.filter((label) => label !== group.label)
                              : [...current, group.label],
                          )
                        }
                      >
                        {group.hidden ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                        {group.label || t('dbx.noGroup')}
                        <small>{group.count}</small>
                      </button>
                    </td>
                  </tr>
                )}
                {!group?.hidden && (
                  <tr data-row-id={row.id}>
                    {properties.map((property, columnIndex) => {
                      const position = { rowId: row.id, propertyId: property.id },
                        active = same(selected, position),
                        editable = !readOnly && !derived.has(property.type),
                        title = property.type === 'title';
                      return (
                        <td
                          key={property.id}
                          role="gridcell"
                          data-property-id={property.id}
                          tabIndex={
                            active ||
                            (!validSelection && row.id === rows[0]?.id && columnIndex === 0)
                              ? 0
                              : -1
                          }
                          aria-selected={active}
                          aria-readonly={!editable}
                          aria-label={`${property.name}: ${valueText(data, property, rowValue(data, row, property)) || t('dbx.cell.empty')}`}
                          style={sticky(columnIndex)}
                          className={`${active ? 'qdb-selected-cell' : ''}${active && editing ? ' qdb-editing-cell' : ''}${title ? ' qdb-title-grid-cell' : ''}${sticky(columnIndex) ? ' qdb-frozen-column' : ''}${view.wrappedProperties?.includes(property.id) ? ' qdb-wrap-cell' : ''}`}
                          ref={(element) => {
                            if (element) cells.current.set(cellKey(position), element);
                            else cells.current.delete(cellKey(position));
                          }}
                          onFocusCapture={() => {
                            if (!same(selection.current, position)) {
                              selection.current = position;
                              writing.current = false;
                              setSelected(position);
                              setEditing(false);
                              setSeed(undefined);
                            }
                          }}
                          onClick={(event) => {
                            if ((event.target as HTMLElement).closest('.qdb-open-row')) return;
                            if (event.target === event.currentTarget) select(position, editable);
                          }}
                          onPaste={(event) => {
                            if (active && !editing && editable && plain.has(property.type)) {
                              event.preventDefault();
                              select(position, true, event.clipboardData.getData('text/plain'));
                            }
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.defaultPrevented ||
                              writing.current ||
                              (event.target as HTMLElement).closest('.qdb-open-row,a[href]')
                            )
                              return;
                            if (
                              editable &&
                              plain.has(property.type) &&
                              (event.key === 'Process' ||
                                event.key === 'Dead' ||
                                event.nativeEvent.keyCode === 229)
                            ) {
                              select(position, true);
                              return;
                            }
                            const arrows = {
                              ArrowLeft: 'previous',
                              ArrowRight: 'next',
                              ArrowUp: 'up',
                              ArrowDown: 'down',
                            } as const;
                            if (event.key in arrows) {
                              event.preventDefault();
                              event.stopPropagation();
                              navigate(position, arrows[event.key as keyof typeof arrows]);
                            } else if (event.key === 'Tab') {
                              event.preventDefault();
                              navigate(position, event.shiftKey ? 'previous' : 'next');
                            } else if (event.key === 'Enter' || event.key === 'F2') {
                              event.preventDefault();
                              event.stopPropagation();
                              if (editable && property.type === 'checkbox') {
                                onUpdate?.(row, property, !rowValue(data, row, property));
                                select(position);
                              } else if (editable) select(position, true);
                              else navigate(position, 'down');
                            } else if (
                              editable &&
                              property.type === 'checkbox' &&
                              event.key === ' '
                            ) {
                              event.preventDefault();
                              event.stopPropagation();
                              onUpdate?.(row, property, !rowValue(data, row, property));
                            } else if (
                              editable &&
                              (event.key === 'Backspace' || event.key === 'Delete')
                            ) {
                              event.preventDefault();
                              event.stopPropagation();
                              onUpdate?.(row, property, null);
                            } else if (
                              editable &&
                              plain.has(property.type) &&
                              event.key.length === 1 &&
                              !event.ctrlKey &&
                              !event.metaKey &&
                              !event.altKey &&
                              !event.nativeEvent.isComposing
                            ) {
                              event.preventDefault();
                              select(position, true, event.key);
                            }
                          }}
                        >
                          <div className={title ? 'qdb-title-cell' : 'qdb-value-cell'}>
                            {title && onOpenRow && (
                              <button
                                type="button"
                                className="qdb-open-row"
                                aria-label={t('dbx.openRow', {
                                  name:
                                    String(row.cells[property.id] ?? '') || t('common.untitled'),
                                })}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onOpenRow(row);
                                }}
                              >
                                <ArrowUpRight size={14} aria-hidden="true" />
                                {t('dbx.open')}
                              </button>
                            )}
                            <CellEditor
                              property={property}
                              value={rowValue(data, row, property)}
                              error={data.errors?.[row.id]?.[property.id]}
                              choices={choices(property)}
                              readOnly={!editable}
                              pageIcon={
                                title && view.showPageIcons !== false
                                  ? (data.rowIcons?.[row.id] ?? '')
                                  : undefined
                              }
                              editing={active && editing}
                              initialInput={active ? seed : undefined}
                              onEditingChange={(value) => {
                                if (value) select(position, true);
                                else if (same(selection.current, position)) {
                                  writing.current = false;
                                  setEditing(false);
                                  setSeed(undefined);
                                }
                              }}
                              onNavigate={(direction) => navigate(position, direction)}
                              onChange={(value) => onUpdate?.(row, property, value)}
                              onUpload={onUpload}
                              onCreateOption={
                                onCreateOption
                                  ? (name) => onCreateOption(property, name)
                                  : undefined
                              }
                            />
                          </div>
                        </td>
                      );
                    })}
                    {!readOnly && <td className="qdb-action-column">{actions(row)}</td>}
                    <td className="qdb-table-spacer" />
                  </tr>
                )}
              </Fragment>
            );
          })}
          {!readOnly && onAdd && (
            <tr className="qdb-new-row">
              <td colSpan={properties.length + 2}>
                <button
                  type="button"
                  className="qdb-add-row"
                  disabled={adding}
                  onClick={() => void add()}
                >
                  <Plus size={15} />
                  {t('dbx.newRow')}
                </button>
              </td>
            </tr>
          )}
        </tbody>
        {properties.some((property) => view.aggregations?.[property.id]) && (
          <tfoot>
            <tr>
              {properties.map((property, index) => (
                <td
                  key={property.id}
                  className={sticky(index) ? 'qdb-frozen-column' : undefined}
                  style={sticky(index)}
                >
                  <Summary
                    property={property}
                    values={summaryRows.map((row) => rowValue(data, row, property))}
                    operation={view.aggregations?.[property.id]}
                    compactCount={view.compactCounts?.includes(property.id)}
                    onChange={
                      !readOnly && onAggregate
                        ? (operation) => onAggregate(property, operation)
                        : undefined
                    }
                  />
                </td>
              ))}
              {!readOnly && <td className="qdb-action-column" />}
              <td className="qdb-table-spacer" />
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}
