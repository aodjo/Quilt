import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import type { DbProperty } from '../../lib/api';
import { propertyTypeIcon } from '../../lib/databaseCells';
import { normalizeSearch } from '../../lib/searchText';

export function DatabasePropertyChoices({ label, listLabel, properties, onSelect }: {
  label: string;
  listLabel: string;
  properties: readonly DbProperty[];
  onSelect: (property: DbProperty) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const term = normalizeSearch(query);
  const matches = properties.filter(({ name }) => normalizeSearch(name).includes(term));
  const activeProperty = matches[activeIndex];
  const listId = `${id}-properties`;

  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);

  return <>
    <input ref={input} type="text" value={query} role="combobox" aria-label={label}
      aria-controls={listId} aria-autocomplete="list" aria-expanded="true"
      aria-activedescendant={activeProperty ? `${id}-${activeProperty.id}` : undefined}
      placeholder={label} onChange={(event) => {
        setActiveIndex(0);
        setQuery(event.currentTarget.value);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && matches.length) {
          event.preventDefault();
          const next = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
          setActiveIndex(next);
          document.getElementById(`${id}-${matches[next].id}`)?.scrollIntoView({ block: 'nearest' });
        } else if (event.key === 'Enter' && activeProperty) {
          event.preventDefault();
          onSelect(activeProperty);
        }
      }} />
    <div id={listId} className="qdb-property-choices" role="listbox" aria-label={listLabel}>
      {matches.map((property, index) => <button key={property.id} id={`${id}-${property.id}`} type="button"
        tabIndex={-1} role="option" aria-selected={index === activeIndex} data-picker-property={property.id}
        onMouseEnter={() => setActiveIndex(index)} onClick={() => onSelect(property)}>
        <span aria-hidden="true">{property.icon || propertyTypeIcon(property.type)}</span>
        <span>{property.name}</span>
      </button>)}
    </div>
    {term && !matches.length && <p role="status">{t('search.noResults')}</p>}
  </>;
}

export function positionPropertyPopover(panel: HTMLElement, trigger: HTMLElement) {
  const anchor = trigger.getBoundingClientRect();
  const below = innerHeight - anchor.bottom;
  const above = anchor.top;
  const openBelow = below >= 190 || below >= above;
  panel.style.setProperty('--qdb-popover-anchor', `${anchor.left}px`);
  panel.style.top = openBelow ? `${anchor.bottom + 6}px` : 'auto';
  panel.style.bottom = openBelow ? 'auto' : `${innerHeight - anchor.top + 6}px`;
  panel.style.maxHeight = `${Math.min(304, (openBelow ? below : above) - 14)}px`;
}
