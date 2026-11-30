import { useLayoutEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { DbPropertyType } from '../../lib/api';
import { useI18n } from '../../i18n';
import { PROPERTY_TYPES } from '../../lib/databaseCells';

export function PropertyTypePicker({
  anchor,
  side,
  onSelect,
  onClose,
}: {
  anchor: HTMLElement;
  side: 'left' | 'right';
  onSelect: (type: DbPropertyType) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const popup = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const options = PROPERTY_TYPES.filter(
    (type) =>
      t(`dbx.property.type.${type}`)
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()) || type.includes(query.trim().toLowerCase()),
  );
  useLayoutEffect(() => {
    const element = popup.current;
    if (!element) return;
    element.showPopover();
    const rect = anchor.getBoundingClientRect();
    const left = side === 'left' ? rect.left - element.offsetWidth : rect.right;
    const top =
      rect.bottom + element.offsetHeight + 8 <= innerHeight
        ? rect.bottom + 4
        : rect.top - element.offsetHeight - 4;
    element.style.left = `${Math.max(8, Math.min(left, innerWidth - element.offsetWidth - 8))}px`;
    element.style.top = `${Math.max(8, top)}px`;
    element.querySelector('input')?.focus();
  }, [anchor, side]);
  return (
    <div
      ref={popup}
      className="qdb-property-type-picker"
      popover="auto"
      role="dialog"
      aria-label={t('dbx.property.typeLabel')}
      onToggle={(event) => {
        if (event.newState === 'closed') onClose();
      }}
    >
      <label>
        <Search size={15} aria-hidden="true" />
        <input
          value={query}
          aria-label={t('dbx.header.searchTypes')}
          placeholder={t('dbx.header.searchTypes')}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              options.length === 1 &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            )
              onSelect(options[0]);
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              popup.current?.querySelector('button')?.focus();
            }
          }}
        />
      </label>
      <div className="qdb-property-type-list">
        {options.map((type) => (
          <button
            type="button"
            key={type}
            className="qdb-column-action"
            onClick={() => onSelect(type)}
          >
            {t(`dbx.property.type.${type}`)}
          </button>
        ))}
        {options.length === 0 && <p role="status">{t('dbx.header.noTypes')}</p>}
      </div>
    </div>
  );
}
