import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  ChevronRight,
  Columns3,
  Copy,
  EyeOff,
  Filter,
  Info,
  Pencil,
  Pin,
  PinOff,
  Smile,
  SquareSplitHorizontal,
  Sigma,
  Trash2,
  WrapText,
} from 'lucide-react';
import type { DbViewAggregation, DbProperty, DbSort, DbView } from '../../lib/api';
import { databaseSortPropertyAllowed } from '../../../../worker/src/lib/database-types';
import {
  databaseGroupModes,
  isDatabaseGroupTimeZone,
} from '../../../../worker/src/lib/database-grouping';
import { useI18n } from '../../i18n';
import { EmojiPicker } from '../EmojiPicker';

export interface TableColumnActions {
  updateView: (patch: Partial<DbView>) => void;
  filter: (property: DbProperty) => void;
  sort: (sorts: DbSort[]) => void;
  updateProperty?: (property: DbProperty, patch: Partial<DbProperty>) => void;
  edit?: (property: DbProperty) => void;
  insert?: (property: DbProperty, side: 'left' | 'right', anchor: HTMLElement) => void;
  duplicate?: (property: DbProperty) => void;
  remove?: (property: DbProperty) => void;
}

interface Props {
  property: DbProperty;
  propertyIcon: string;
  view: DbView;
  actions: TableColumnActions;
  calculations: DbViewAggregation[];
  canFreeze: () => boolean;
}

type CalculationGroup = 'count' | 'percent' | 'number' | 'date';
const calculationGroups: Record<CalculationGroup, DbViewAggregation[]> = {
  count: ['count', 'count_values', 'count_unique', 'count_empty', 'count_not_empty'],
  percent: ['percent_empty', 'percent_not_empty', 'percent_checked'],
  number: ['sum', 'average', 'min', 'max'],
  date: ['earliest_date', 'latest_date'],
};
const calculationGroupKeys = Object.keys(calculationGroups) as CalculationGroup[];

function changeGrouping(view: DbView, property: DbProperty): Partial<DbView> {
  if (view.groupBy === property.id) return { groupBy: '', groupSettings: null };
  if (!databaseGroupModes(property).includes('relative')) {
    return { groupBy: property.id, groupSettings: null };
  }
  const browserTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    groupBy: property.id,
    groupSettings: {
      propertyId: property.id,
      mode: 'relative',
      sort: 'asc',
      timeZone: isDatabaseGroupTimeZone(browserTimeZone) ? browserTimeZone : 'UTC',
    },
  };
}

function hideColumn(view: DbView, propertyId: string): Partial<DbView> {
  const hiddenProperties = [...new Set([...view.hiddenProperties, propertyId])];
  if (view.frozenThrough !== propertyId) return { hiddenProperties };
  const index = view.propertyOrder.indexOf(propertyId);
  const previousVisible = view.propertyOrder
    .slice(0, Math.max(0, index))
    .filter((id) => !hiddenProperties.includes(id))
    .at(-1);
  return { hiddenProperties, frozenThrough: previousVisible ?? '' };
}

function SideMenu({
  anchor,
  label,
  children,
}: {
  anchor: HTMLElement | null;
  label: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const position = () => {
      if (!anchor || !panel.current) return;
      const bounds = anchor.getBoundingClientRect();
      const container =
        anchor.closest('.qdb-column-submenu,.qdb-column-menu')?.getBoundingClientRect() ?? bounds;
      const box = panel.current;
      const useRight = innerWidth - container.right >= box.offsetWidth;
      const left = useRight ? container.right - 1 : container.left - box.offsetWidth + 1;
      box.style.left = `${Math.max(8, Math.min(left, innerWidth - box.offsetWidth - 8))}px`;
      box.style.top = `${Math.max(8, Math.min(bounds.top, innerHeight - box.offsetHeight - 8))}px`;
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [anchor]);
  return (
    <div
      ref={panel}
      className="qdb-column-submenu"
      role="group"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        const items = [...event.currentTarget.querySelectorAll('button:not(:disabled)')];
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const step = event.key === 'ArrowDown' ? 1 : -1;
        (items[(index + step + items.length) % items.length] as HTMLElement | undefined)?.focus();
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}

export function TableColumnMenu({
  property,
  propertyIcon,
  view,
  actions,
  calculations,
  canFreeze,
}: Props) {
  const { t } = useI18n();
  const { updateProperty, edit, insert, duplicate, remove } = actions;
  const title = property.type === 'title';
  const dataColumn = property.type !== 'button';
  const sortable = databaseSortPropertyAllowed(property);
  const icon = property.icon || propertyIcon;
  const canGroup = dataColumn && property.type !== 'file' &&
    (property.type !== 'formula' || !!property.formula) &&
    (property.type !== 'rollup' || !!property.rollup);
  const canWrap = dataColumn && property.type !== 'checkbox';
  const canDuplicate = !title && property.type !== 'relation' && !!duplicate;
  const visibleCalculationGroups = calculationGroupKeys.filter((key) =>
    calculations.some((operation) => calculationGroups[key].includes(operation)),
  );
  const id = useId(),
    trigger = useRef<HTMLButtonElement>(null),
    popup = useRef<HTMLDivElement>(null);
  const [draftName, setDraftName] = useState(property.name);
  const [draftDescription, setDraftDescription] = useState(property.description ?? '');
  const [showDescription, setShowDescription] = useState(false);
  const [showPropertyIcon, setShowPropertyIcon] = useState(false);
  const [section, setSection] = useState<{
    kind: 'sort' | 'calculate';
    anchor: HTMLButtonElement;
  } | null>(null);
  const [category, setCategory] = useState<{
    kind: CalculationGroup;
    anchor: HTMLButtonElement;
  } | null>(null);
  const submenu = section?.kind;
  const calculationMenu = category?.kind;
  const openSubmenu = (kind: NonNullable<typeof section>['kind'], anchor: HTMLButtonElement) => {
    if (submenu !== kind) setCategory(null);
    setSection({ kind, anchor });
  };
  const [freezeAllowed, setFreezeAllowed] = useState(true);
  const frozen = view.frozenThrough === property.id;
  const wrapped = !!view.wrappedProperties?.includes(property.id);
  const grouped = view.groupBy === property.id;
  const sort = view.sorts.find((sort) => sort.propertyId === property.id)?.direction;
  const close = () => {
    popup.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };
  const apply = (patch: Partial<DbView>) => actions.updateView(patch);
  const saveName = (value: string) => {
    const name = value.trim();
    if (name && name !== property.name) updateProperty?.(property, { name });
    setDraftName(name || property.name);
  };
  const saveDescription = (value: string) => {
    const description = value.trim();
    if (description !== (property.description ?? ''))
      updateProperty?.(property, { description });
  };
  const changeSort = (direction?: 'asc' | 'desc') => {
    actions.sort(direction ? [{ propertyId: property.id, direction }] : []);
    close();
  };
  const calculate = (operation?: DbViewAggregation) => {
    const aggregations = { ...view.aggregations };
    if (operation) aggregations[property.id] = operation;
    else delete aggregations[property.id];
    apply({ aggregations });
    close();
  };
  const positionPopup = () => {
    const element = popup.current,
      anchor = trigger.current;
    if (!element?.matches(':popover-open') || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(innerWidth - element.offsetWidth - 8, rect.left));
    const below = innerHeight - rect.bottom;
    const top =
      below >= element.offsetHeight + 4 || below >= rect.top
        ? Math.min(rect.bottom + 4, innerHeight - element.offsetHeight - 8)
        : rect.top - element.offsetHeight - 4;
    element.style.left = `${left}px`;
    element.style.top = `${Math.max(8, top)}px`;
  };
  useLayoutEffect(positionPopup, [submenu, calculationMenu, showDescription, showPropertyIcon]);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-label={t('dbx.editProperty', { name: property.name })}
      >
        <span className="qdb-property-icon">{icon}</span>
        <span>{property.name}</span>
      </button>
      <div
        id={id}
        ref={popup}
        popover="auto"
        className="qdb-column-menu"
        role="dialog"
        aria-label={t('dbx.editProperty', { name: property.name })}
        onBeforeToggle={(event) => {
          if (event.newState !== 'open') return;
          const anchor = trigger.current?.getBoundingClientRect();
          if (anchor) {
            event.currentTarget.style.left = `clamp(8px, ${anchor.left}px, calc(100vw - min(276px, 100vw - 16px) - 8px))`;
            event.currentTarget.style.top = `${anchor.bottom + 4}px`;
          }
          setDraftName(property.name);
          setDraftDescription(property.description ?? '');
          setShowDescription(false);
          setShowPropertyIcon(false);
          setSection(null);
          setCategory(null);
          setFreezeAllowed(canFreeze());
        }}
        onToggle={positionPopup}
        onPointerOver={(event) => {
          const button = (event.target as HTMLElement).closest('button');
          if (
            button &&
            !button.closest('.qdb-column-submenu') &&
            !button.hasAttribute('data-submenu')
          ) {
            setSection(null);
            setCategory(null);
          }
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !submenu) return;
          if (event.key === 'Escape' || event.key === 'ArrowLeft') {
            event.preventDefault();
            if (calculationMenu) {
              setCategory(null);
              category?.anchor?.focus();
            } else {
              setSection(null);
              section?.anchor?.focus();
            }
          } else if (event.key === 'ArrowRight' && event.target === section?.anchor) {
            event.preventDefault();
            popup.current
              ?.querySelector<HTMLButtonElement>('.qdb-column-submenu button:not(:disabled)')
              ?.focus();
          }
        }}
      >
        {updateProperty ? (
          <div className="qdb-column-menu-name">
            <button
              type="button"
              aria-expanded={showPropertyIcon}
              aria-label={t('dbx.header.propertyIcon')}
              onClick={() => setShowPropertyIcon((value) => !value)}
            >
              {icon}
            </button>
            <input
              aria-label={t('dbx.property.name')}
              maxLength={200}
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
              onBlur={(event) => saveName(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
                  event.currentTarget.blur();
              }}
            />
            <button
              type="button"
              aria-expanded={showDescription}
              aria-label={t('dbx.header.description')}
              title={property.description || t('dbx.header.description')}
              onClick={() => setShowDescription((value) => !value)}
            >
              <Info size={16} />
            </button>
          </div>
        ) : (
          <div className="qdb-column-menu-name">
            <span aria-hidden="true">{icon}</span>
            <strong>{property.name}</strong>
          </div>
        )}
        {showPropertyIcon && updateProperty && (
          <div className="qdb-column-icon-picker">
            <EmojiPicker
              onSelect={(icon) => updateProperty(property, { icon })}
              onRemove={
                property.icon ? () => updateProperty(property, { icon: '' }) : undefined
              }
              onClose={() => setShowPropertyIcon(false)}
            />
          </div>
        )}
        {showDescription && updateProperty && (
          <textarea
            aria-label={t('dbx.header.description')}
            placeholder={t('dbx.header.description')}
            value={draftDescription}
            maxLength={2000}
            onChange={(event) => setDraftDescription(event.target.value)}
            onBlur={(event) => saveDescription(event.currentTarget.value)}
          />
        )}
        {title && (
          <button
            type="button"
            className="qdb-column-action"
            role="switch"
            aria-checked={view.showPageIcons !== false}
            onClick={() => apply({ showPageIcons: view.showPageIcons === false })}
          >
            <Smile size={16} />
            {t('dbx.header.pageIcons')}
            <span className="qdb-column-switch" aria-hidden="true" />
          </button>
        )}
        {!title && edit && (
          <button
            type="button"
            className="qdb-column-action"
            onClick={() => {
              close();
              edit(property);
            }}
          >
            <Pencil size={16} />
            {t('dbx.header.editColumn')}
          </button>
        )}
        <hr />
        {dataColumn && <button
          type="button"
          className="qdb-column-action"
          onClick={() => {
            close();
            actions.filter(property);
          }}
        >
          <Filter size={16} />
          {t('dbx.filters')}
        </button>}
        {dataColumn && <button
          type="button"
          className="qdb-column-action"
          data-submenu
          disabled={!sortable}
          aria-expanded={sortable && submenu === 'sort'}
          onPointerEnter={(event) => {
            if (sortable && event.pointerType === 'mouse') openSubmenu('sort', event.currentTarget);
          }}
          onClick={(event) => openSubmenu('sort', event.currentTarget)}
        >
          <ArrowDownUp size={16} />
          {t('dbx.sorts')}
          <ChevronRight size={14} className="qdb-column-chevron" />
        </button>}
        {(canGroup || grouped) && (
          <button
            type="button"
            className="qdb-column-action"
            onClick={() => {
              apply(changeGrouping(view, property));
              close();
            }}
          >
            <Columns3 size={16} />
            {t(grouped ? 'dbx.header.ungroup' : 'dbx.header.group')}
          </button>
        )}
        {(visibleCalculationGroups.length > 0 || view.aggregations?.[property.id]) && (
          <button
            type="button"
            className="qdb-column-action"
            data-submenu
            aria-expanded={submenu === 'calculate'}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') openSubmenu('calculate', event.currentTarget);
            }}
            onClick={(event) => openSubmenu('calculate', event.currentTarget)}
          >
            <Sigma size={16} />
            {t('dbx.calculate')}
            <ChevronRight size={14} className="qdb-column-chevron" />
          </button>
        )}
        <button
          type="button"
          className="qdb-column-action"
          disabled={!frozen && !freezeAllowed}
          title={!frozen && !freezeAllowed ? t('dbx.header.freezeSpace') : undefined}
          onClick={() => {
            apply({ frozenThrough: frozen ? '' : property.id });
            close();
          }}
        >
          {frozen ? <PinOff size={16} /> : <Pin size={16} />}
          {t(frozen ? 'dbx.header.unfreeze' : 'dbx.header.freeze')}
        </button>
        {!title && (
          <button
            type="button"
            className="qdb-column-action"
            onClick={() => {
              close();
              apply(hideColumn(view, property.id));
            }}
          >
            <EyeOff size={16} />
            {t('dbx.header.hideColumn')}
          </button>
        )}
        {canWrap && (
          <button
            type="button"
            className="qdb-column-action"
            onClick={() => {
              apply({
                wrappedProperties: wrapped
                  ? view.wrappedProperties?.filter((id) => id !== property.id)
                  : [...(view.wrappedProperties ?? []), property.id],
              });
              close();
            }}
          >
            <WrapText size={16} />
            {t(wrapped ? 'dbx.header.unwrap' : 'dbx.header.wrap')}
          </button>
        )}
        {(insert || canDuplicate || (!title && remove)) && <hr />}
        {insert && (['left', 'right'] as const).map((side) => (
          <button
            type="button"
            key={side}
            className="qdb-column-action"
            onClick={() => {
              close();
              if (trigger.current) insert(property, side, trigger.current);
            }}
          >
            <SquareSplitHorizontal size={16} />
            {t(side === 'left' ? 'dbx.header.insertLeft' : 'dbx.header.insertRight')}
          </button>
        ))}
        {canDuplicate && (
          <button
            type="button"
            className="qdb-column-action"
            onClick={() => {
              close();
              duplicate(property);
            }}
          >
            <Copy size={16} />
            {t('dbx.property.duplicate')}
          </button>
        )}
        {!title && remove && (
          <button
            type="button"
            className="qdb-column-action qdb-column-action-danger"
            onClick={() => {
              close();
              remove(property);
            }}
          >
            <Trash2 size={16} />
            {t('dbx.property.delete')}
          </button>
        )}
        {sortable && submenu === 'sort' && (
          <SideMenu anchor={section?.anchor ?? null} label={t('dbx.sorts')}>
            <button
              type="button"
              className="qdb-column-action"
              aria-pressed={sort === 'asc'}
              onClick={() => changeSort('asc')}
            >
              <ArrowUp size={14} />
              {t('dbx.ascending')}
            </button>
            <button
              type="button"
              className="qdb-column-action"
              aria-pressed={sort === 'desc'}
              onClick={() => changeSort('desc')}
            >
              <ArrowDown size={14} />
              {t('dbx.descending')}
            </button>
          </SideMenu>
        )}
        {submenu === 'calculate' && (
          <SideMenu anchor={section?.anchor ?? null} label={t('dbx.calculate')}>
            <button
              type="button"
              className="qdb-column-action"
              aria-pressed={!view.aggregations?.[property.id]}
              onPointerEnter={() => setCategory(null)}
              onClick={() => calculate()}
            >
              {t('dbx.noCalculation')}
            </button>
            {visibleCalculationGroups.map((category) => {
              const show = (button: HTMLButtonElement) => {
                setCategory({ kind: category, anchor: button });
              };
              return (
                <button
                  type="button"
                  key={category}
                  className="qdb-column-action"
                  aria-expanded={calculationMenu === category}
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'mouse') show(event.currentTarget);
                  }}
                  onClick={(event) => show(event.currentTarget)}
                >
                  {t(`dbx.header.calculate.${category}`)}
                  <ChevronRight size={14} className="qdb-column-chevron" />
                </button>
              );
            })}
            {calculationMenu && (
              <SideMenu
                key={calculationMenu}
                anchor={category?.anchor ?? null}
                label={t(`dbx.header.calculate.${calculationMenu}`)}
              >
                {calculationMenu === 'count' && (
                  <button
                    type="button"
                    className="qdb-column-action"
                    role="switch"
                    disabled={!view.aggregations?.[property.id]?.startsWith('count')}
                    aria-checked={view.compactCounts?.includes(property.id) ?? false}
                    onClick={() =>
                      apply({
                        compactCounts: view.compactCounts?.includes(property.id)
                          ? view.compactCounts.filter((id) => id !== property.id)
                          : [...(view.compactCounts ?? []), property.id],
                      })
                    }
                  >
                    {t('dbx.header.calculate.compactCount')}
                    <span className="qdb-column-switch" aria-hidden="true" />
                  </button>
                )}
                {calculations
                  .filter((operation) => calculationGroups[calculationMenu].includes(operation))
                  .map((operation) => (
                    <button
                      type="button"
                      key={operation}
                      className="qdb-column-action"
                      aria-pressed={view.aggregations?.[property.id] === operation}
                      onClick={() => calculate(operation)}
                    >
                      {t(`dbx.property.aggregate.${operation}`)}
                    </button>
                  ))}
              </SideMenu>
            )}
          </SideMenu>
        )}
      </div>
    </>
  );
}
