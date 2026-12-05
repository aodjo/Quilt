import { useId, useRef, useState } from 'react';
import { ListFilter, Plus } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { DbProperty } from '../../lib/api';
import { propertyTypeIcon } from '../../lib/databaseCells';
import { normalizeSearch } from '../../lib/searchText';

export interface DatabaseFilterPickerProps {
  run: () => void;
  count?: number;
  active?: boolean;
  expanded?: boolean;
  variant?: 'add';
  quick?: {
    properties: readonly DbProperty[];
    onSelect: (property: DbProperty) => void;
  };
}

export function DatabaseFilterPicker({ run, count, active, expanded, variant, quick }: DatabaseFilterPickerProps) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const term = normalizeSearch(query);
  const matches = quick?.properties.filter(({ name }) => normalizeSearch(name).includes(term));
  const activeProperty = matches?.[activeIndex];
  const listId = `${id}-properties`;
  const label = t(variant ? 'dbx.addFilter' : 'dbx.filters');
  const reset = () => {
    setQuery('');
    setActiveIndex(0);
  };
  const select = (property: DbProperty) => {
    panel.current?.hidePopover();
    reset();
    quick?.onSelect(property);
  };

  return <>
    <button type="button" ref={trigger} className={variant ? 'qdb-text-button qdb-add-quick-filter' : 'qdb-tool-icon'}
      data-database-tool={variant ? undefined : 'filters'}
      data-active={!!(active || count) || undefined}
      aria-label={label} title={label} aria-haspopup={expanded === undefined ? 'dialog' : undefined}
      aria-description={count ? t('dbx.header.appliedCount', { count }) : undefined}
      popoverTarget={quick ? id : undefined} aria-controls={quick ? id : undefined}
      aria-expanded={expanded ?? (quick ? open : undefined)} onClick={quick ? undefined : run}>
      {variant ? <><Plus size={13} aria-hidden="true" /> {label}</> : <ListFilter size={16} aria-hidden="true" />}
    </button>
    {quick && <div ref={panel} id={id} className="qdb-filter-picker" data-database-filter-picker=""
      popover="auto" role="dialog" aria-label={t('dbx.header.chooseFilterProperty')}
      onBeforeToggle={(event) => {
        if (event.newState !== 'open' || !trigger.current) return;
        const anchor = trigger.current.getBoundingClientRect();
        const viewportWidth = document.documentElement.clientWidth;
        const width = Math.min(264, viewportWidth - 16);
        const below = innerHeight - anchor.bottom;
        const above = anchor.top;
        const openBelow = below >= 190 || below >= above;
        const style = event.currentTarget.style;
        style.left = `${Math.max(8, Math.min(anchor.left, viewportWidth - width - 8))}px`;
        style.top = openBelow ? `${anchor.bottom + 6}px` : 'auto';
        style.bottom = openBelow ? 'auto' : `${innerHeight - anchor.top + 6}px`;
        style.maxHeight = `${Math.min(304, (openBelow ? below : above) - 14)}px`;
      }}
      onToggle={({ newState }) => {
        setOpen(newState === 'open');
        if (newState === 'open') input.current?.focus({ preventScroll: true });
        else reset();
      }}>
      <input ref={input} type="text" value={query} role="combobox" aria-label={t('dbx.header.chooseFilterProperty')}
        aria-controls={listId} aria-autocomplete="list" aria-expanded={open}
        aria-activedescendant={activeProperty ? `${id}-${activeProperty.id}` : undefined}
        placeholder={t('dbx.header.chooseFilterProperty')} onChange={(event) => {
          setActiveIndex(0);
          setQuery(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && matches?.length) {
            event.preventDefault();
            const next = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
            setActiveIndex(next);
            document.getElementById(`${id}-${matches[next].id}`)?.scrollIntoView({ block: 'nearest' });
          } else if (event.key === 'Enter' && activeProperty) {
            event.preventDefault();
            select(activeProperty);
          }
        }} />
      <div id={listId} className="qdb-filter-picker-properties" role="listbox" aria-label={label}>
        {matches?.map((property, index) => <button key={property.id} id={`${id}-${property.id}`} type="button"
          tabIndex={-1} role="option" aria-selected={index === activeIndex} data-filter-property={property.id}
          onMouseEnter={() => setActiveIndex(index)} onClick={() => select(property)}>
          <span aria-hidden="true">{property.icon || propertyTypeIcon(property.type)}</span>
          <span>{property.name}</span>
        </button>)}
      </div>
      {term && !matches?.length && <p role="status">{t('search.noResults')}</p>}
      <button type="button" className="qdb-filter-picker-advanced" data-database-advanced-filter=""
        onClick={() => { panel.current?.hidePopover(); reset(); run(); }}>
        <Plus size={15} aria-hidden="true" /> {t('dbx.header.addAdvancedFilter')}
      </button>
    </div>}
  </>;
}
