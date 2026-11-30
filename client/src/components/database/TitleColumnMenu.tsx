import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  ChevronRight,
  Columns3,
  Filter,
  Info,
  Pin,
  PinOff,
  Smile,
  Sparkles,
  SquareSplitHorizontal,
  Sigma,
  WrapText,
} from 'lucide-react';
import type { DbAggregation, DbProperty, DbView } from '../../lib/api';
import { useI18n } from '../../i18n';
import { EmojiPicker } from '../EmojiPicker';

export interface TitleColumnActions {
  updateProperty: (property: DbProperty, patch: Partial<DbProperty>) => void;
  updateView: (patch: Partial<DbView>) => void;
  filter: (property: DbProperty) => void;
  insert: (property: DbProperty, side: 'left' | 'right') => void;
  autofill?: (property: DbProperty) => void;
}

interface Props {
  property: DbProperty;
  view: DbView;
  actions: TitleColumnActions;
  calculations: DbAggregation[];
  canFreeze: () => boolean;
}

export function TitleColumnMenu({ property, view, actions, calculations, canFreeze }: Props) {
  const { t } = useI18n();
  const id = useId(),
    trigger = useRef<HTMLButtonElement>(null),
    popup = useRef<HTMLDivElement>(null);
  const [draftName, setDraftName] = useState(property.name);
  const [draftDescription, setDraftDescription] = useState(property.description ?? '');
  const [showDescription, setShowDescription] = useState(false);
  const [showPropertyIcon, setShowPropertyIcon] = useState(false);
  const [submenu, setSubmenu] = useState<'sort' | 'calculate' | null>(null);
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
    if (name && name !== property.name) actions.updateProperty(property, { name });
    setDraftName(name || property.name);
  };
  const saveDescription = (value: string) => {
    const description = value.trim();
    if (description !== (property.description ?? ''))
      actions.updateProperty(property, { description });
  };
  const changeSort = (direction?: 'asc' | 'desc') => {
    const sorts = view.sorts.filter((sort) => sort.propertyId !== property.id);
    if (direction) sorts.unshift({ propertyId: property.id, direction });
    apply({ sorts });
    close();
  };
  const calculate = (operation?: DbAggregation) => {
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
  useLayoutEffect(positionPopup, [submenu, showDescription, showPropertyIcon]);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-label={t('dbx.editProperty', { name: property.name })}
      >
        <span className="qdb-property-icon">{property.icon || 'Aa'}</span>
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
          setSubmenu(null);
          setFreezeAllowed(canFreeze());
        }}
        onToggle={positionPopup}
      >
        <div className="qdb-column-menu-name">
          <button
            type="button"
            aria-expanded={showPropertyIcon}
            aria-label={t('dbx.header.propertyIcon')}
            onClick={() => setShowPropertyIcon((value) => !value)}
          >
            {property.icon || 'Aa'}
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
        {showPropertyIcon && (
          <div className="qdb-column-icon-picker">
            <EmojiPicker
              onSelect={(icon) => actions.updateProperty(property, { icon })}
              onRemove={
                property.icon ? () => actions.updateProperty(property, { icon: '' }) : undefined
              }
              onClose={() => setShowPropertyIcon(false)}
            />
          </div>
        )}
        {showDescription && (
          <textarea
            aria-label={t('dbx.header.description')}
            placeholder={t('dbx.header.description')}
            value={draftDescription}
            maxLength={2000}
            onChange={(event) => setDraftDescription(event.target.value)}
            onBlur={(event) => saveDescription(event.currentTarget.value)}
          />
        )}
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
        {actions.autofill && (
          <button
            type="button"
            className="qdb-column-action"
            onClick={() => {
              close();
              actions.autofill?.(property);
            }}
          >
            <Sparkles size={16} />
            {t('dbx.header.autofill')}
            <ChevronRight size={14} className="qdb-column-chevron" />
          </button>
        )}
        <hr />
        <button
          type="button"
          className="qdb-column-action"
          onClick={() => {
            close();
            actions.filter(property);
          }}
        >
          <Filter size={16} />
          {t('dbx.filters')}
        </button>
        <button
          type="button"
          className="qdb-column-action"
          aria-expanded={submenu === 'sort'}
          onClick={() => setSubmenu(submenu === 'sort' ? null : 'sort')}
        >
          <ArrowDownUp size={16} />
          {t('dbx.sorts')}
          <ChevronRight size={14} className="qdb-column-chevron" />
        </button>
        {submenu === 'sort' && (
          <div className="qdb-column-submenu" role="group" aria-label={t('dbx.sorts')}>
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
            {sort && (
              <button type="button" className="qdb-column-action" onClick={() => changeSort()}>
                {t('dbx.removeSort')}
              </button>
            )}
          </div>
        )}
        <button
          type="button"
          className="qdb-column-action"
          onClick={() => {
            apply({ groupBy: grouped ? '' : property.id });
            close();
          }}
        >
          <Columns3 size={16} />
          {t(grouped ? 'dbx.header.ungroup' : 'dbx.header.group')}
        </button>
        <button
          type="button"
          className="qdb-column-action"
          aria-expanded={submenu === 'calculate'}
          onClick={() => setSubmenu(submenu === 'calculate' ? null : 'calculate')}
        >
          <Sigma size={16} />
          {t('dbx.calculate')}
          <ChevronRight size={14} className="qdb-column-chevron" />
        </button>
        {submenu === 'calculate' && (
          <div className="qdb-column-submenu" role="group" aria-label={t('dbx.calculate')}>
            <button
              type="button"
              className="qdb-column-action"
              aria-pressed={!view.aggregations?.[property.id]}
              onClick={() => calculate()}
            >
              {t('dbx.noCalculation')}
            </button>
            {calculations.map((operation) => (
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
          </div>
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
        <hr />
        {(['left', 'right'] as const).map((side) => (
          <button
            type="button"
            key={side}
            className="qdb-column-action"
            onClick={() => {
              close();
              actions.insert(property, side);
            }}
          >
            <SquareSplitHorizontal size={16} />
            {t(side === 'left' ? 'dbx.header.insertLeft' : 'dbx.header.insertRight')}
          </button>
        ))}
      </div>
    </>
  );
}
