import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { FileText, Search, SlidersHorizontal, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { normalizeSearch } from '../../lib/searchText';
import type { CellChoice } from './CellValue';
import { RelationDisplaySettings, type RelationDisplayConfiguration, type RelationSettings } from './RelationDisplaySettings';
import './relation-picker.css';

interface RelationPickerProps {
  relation?: RelationSettings;
  value: string[];
  choices?: CellChoice[];
  onChange: (ids: string[]) => void;
  onClose: (restoreFocus: boolean) => void;
  onOpen?: (id: string) => void;
  onUpdateDisplay?: (databaseId: string, configuration: RelationDisplayConfiguration) => Promise<unknown>;
  renderPageLabel: (choice: CellChoice | undefined, title: string) => ReactNode;
}

export function RelationPicker({
  relation, value, choices = [], onChange, onClose, onOpen, onUpdateDisplay, renderPageLabel,
}: RelationPickerProps) {
  const { t } = useI18n();
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const optionList = useRef<HTMLDivElement>(null);
  const displayTrigger = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState(value);
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string>();
  const [displayOpen, setDisplayOpen] = useState(false);
  const single = relation?.limit === 1;
  // A limit change preserves prior links. The first link occupies the one-page picker slot.
  const linked = single ? selected.slice(0, 1) : selected;
  const choicesById = new Map(choices.map((choice) => [choice.id, choice]));
  const normalizedQuery = normalizeSearch(query);
  const available = choices.filter((choice) => !linked.includes(choice.id) && normalizeSearch(choice.title).includes(normalizedQuery));
  const activeIndex = available.findIndex((choice) => choice.id === activeId);
  const optionId = (index: number) => `${id}-option-${index}`;

  const change = (next: string[]) => {
    setSelected(next);
    setActiveId(undefined);
    onChange(next);
  };

  const select = (rowId: string) => {
    change(single ? [rowId] : [...selected, rowId]);
    if (single) onClose(true);
    else setQuery('');
  };

  const handleSearchKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !available.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = activeIndex === -1 && step === -1 ? available.length - 1 :
        (activeIndex + step + available.length) % available.length;
      setActiveId(available[next].id);
      optionList.current?.children.item(next)?.scrollIntoView({ block: 'nearest' });
    }
    if (event.key === 'Enter' && (activeIndex >= 0 || normalizedQuery)) {
      event.preventDefault();
      select(available[Math.max(0, activeIndex)].id);
    }
  };

  return (
    <div
      className="qdb-relation-picker"
      onKeyDown={(event) => {
        if (event.key !== 'Tab' || event.defaultPrevented) return;
        const target = event.target as HTMLElement;
        const scope = target.closest('.qdb-relation-display-settings') ?? event.currentTarget;
        const controls = Array.from(scope.querySelectorAll<HTMLElement>('[data-relation-focus]:not(:disabled)'));
        const focused = controls.indexOf(target);
        const next = controls[focused + (event.shiftKey ? -1 : 1)];
        if (focused === -1 || !next) return;
        event.preventDefault();
        next.focus();
      }}
    >
      <label className="qdb-cell-popover-search">
        <Search size={16} aria-hidden="true" />
        <input
          ref={search}
          data-initial-focus
          data-relation-focus
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-label={t('dbx.cell.relationSearch')}
          aria-controls={`${id}-available`}
          aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
          placeholder={t('dbx.cell.relationSearch')}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveId(undefined); }}
          onKeyDown={handleSearchKeys}
        />
      </label>
      <div className="qdb-cell-choice-list">
        {linked.length > 0 && (
          <div role="group" aria-labelledby={`${id}-selected`} className="qdb-relation-selected">
            <div id={`${id}-selected`} className="qdb-cell-status-heading">{t('dbx.cell.relationSelected')}</div>
            {linked.map((rowId) => {
              const choice = choicesById.get(rowId);
              const title = choice?.title ?? t('dbx.cell.unavailableRelation');
              const label = <><FileText size={15} aria-hidden="true" />{renderPageLabel(choice, title)}</>;
              const open = onOpen && choice ? () => { onClose(false); onOpen(rowId); } : undefined;
              return (
                <div key={rowId} className="qdb-cell-option-row qdb-relation-selected-row">
                  {open ? (
                    <button type="button" data-relation-focus className="qdb-cell-option qdb-relation-page" onClick={open}>
                      {label}
                    </button>
                  ) : (
                    <span className="qdb-relation-page qdb-relation-page-label">{label}</span>
                  )}
                  <button
                    type="button"
                    data-relation-focus
                    className="qdb-relation-unlink"
                    aria-label={t('dbx.cell.relationUnlink', { name: title })}
                    onClick={() => {
                      change(selected.filter((selectedId) => selectedId !== rowId));
                      search.current?.focus();
                    }}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className="qdb-cell-status-heading qdb-relation-available-heading">
          <span id={`${id}-options`}>{t(single && linked.length ? 'dbx.cell.relationReplace' : 'dbx.cell.relationAvailable')}</span>
          {relation && onUpdateDisplay && (
            <button ref={displayTrigger} type="button" data-relation-focus className="qdb-relation-unlink"
              aria-label={t('dbx.cell.relationDisplayProperties')} title={t('dbx.cell.relationDisplayProperties')}
              aria-haspopup="dialog" aria-expanded={displayOpen}
              onClick={() => setDisplayOpen((open) => !open)}>
              <SlidersHorizontal size={15} aria-hidden="true" />
            </button>
          )}
        </div>
        <div ref={optionList} id={`${id}-available`} role="listbox" aria-labelledby={`${id}-options`}>
          {available.map((choice, index) => (
            <button
              key={choice.id}
              id={optionId(index)}
              type="button"
              role="option"
              aria-selected={false}
              tabIndex={-1}
              className={`qdb-cell-option qdb-relation-page${activeIndex === index ? ' active' : ''}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => select(choice.id)}
            >
              <FileText size={15} aria-hidden="true" />
              {renderPageLabel(choice, choice.title)}
            </button>
          ))}
        </div>
        {available.length === 0 && <div className="qdb-cell-status-heading">{t('dbx.cell.noChoices')}</div>}
      </div>
      {displayOpen && relation && onUpdateDisplay && (
        <RelationDisplaySettings key={relation.databaseId} anchor={displayTrigger} relation={relation}
          onChange={onUpdateDisplay} onClose={() => setDisplayOpen(false)} />
      )}
    </div>
  );
}
