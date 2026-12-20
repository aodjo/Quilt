import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { FileText, LoaderCircle, Plus, Search, SlidersHorizontal, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { ApiError, type DbRelationCreateRequest } from '../../lib/api';
import { normalizeSearch } from '../../lib/searchText';
import type { CellChoice } from './CellValue';
import { RelationDisplaySettings, type RelationDisplayConfiguration, type RelationSettings } from './RelationDisplaySettings';
import './relation-picker.css';

interface RelationPickerProps {
  relation?: RelationSettings;
  value: string[];
  choices?: CellChoice[];
  onChange: (ids: string[]) => void | Promise<unknown>;
  onClose: (restoreFocus: boolean) => void;
  onOpen?: (id: string) => void;
  onUpdateDisplay?: (databaseId: string, configuration: RelationDisplayConfiguration) => Promise<unknown>;
  onCreatePage?: (body: DbRelationCreateRequest) => Promise<void>;
  renderPageLabel: (choice: CellChoice | undefined, title: string) => ReactNode;
}

interface CreateAttempt { body: DbRelationCreateRequest; outcomeUnknown: boolean }

export function RelationPicker({
  relation, value, choices = [], onChange, onClose, onOpen, onUpdateDisplay, onCreatePage, renderPageLabel,
}: RelationPickerProps) {
  const { t } = useI18n();
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const optionList = useRef<HTMLDivElement>(null);
  const displayTrigger = useRef<HTMLButtonElement>(null);
  const selectionWrite = useRef<Promise<unknown>>(undefined);
  const createAttempt = useRef<CreateAttempt>(undefined);
  const [optimisticSelection, setOptimisticSelection] = useState<string[]>();
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>();
  const [displayOpen, setDisplayOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const selected = optimisticSelection ?? value;
  const single = relation?.limit === 1;
  const hidden = new Set(relation?.hiddenRowIds);
  const visibleSelected = selected.filter((id) => !hidden.has(id));
  // A limit change preserves prior links. The first link occupies the one-page picker slot.
  const linked = single ? visibleSelected.slice(0, 1) : visibleSelected;
  const choicesById = new Map(choices.map((choice) => [choice.id, choice]));
  const normalizedQuery = normalizeSearch(query);
  const available = choices.filter(({ id, title }) => !hidden.has(id) &&
    !linked.includes(id) && normalizeSearch(title).includes(normalizedQuery));
  const title = query.trim();
  const canCreate = !!(onCreatePage && relation && title && title.length <= 1000);
  const count = available.length + (canCreate ? 1 : 0);
  const activeIndex = canCreate && activeId === null ? available.length : available.findIndex((choice) => choice.id === activeId);
  const optionId = (index: number) => `${id}-option-${index}`;

  const change = (next: string[]) => {
    setOptimisticSelection(next);
    setActiveId(undefined);
    setCreateError('');
    const write = Promise.resolve(onChange(next));
    selectionWrite.current = write;
    const settle = () => {
      if (selectionWrite.current === write) {
        selectionWrite.current = undefined;
        setOptimisticSelection(undefined);
      }
    };
    void write.then(settle, settle);
  };

  const select = (rowId: string) => {
    change(single ? [rowId] : [...selected, rowId]);
    if (single) onClose(true);
    else setQuery('');
  };

  const create = async () => {
    if (!canCreate || !relation || !onCreatePage || creating) return;
    setCreating(true);
    setCreateError('');
    let submitted: CreateAttempt | undefined;
    try {
      await selectionWrite.current;
      const previous = createAttempt.current;
      const mayRetry = previous?.body.title === title && previous.body.expectedTargetId === relation.databaseId &&
        (previous.outcomeUnknown || JSON.stringify(previous.body.expectedSelection) === JSON.stringify(selected));
      const attempt = mayRetry ? previous : {
        body: { title, requestId: crypto.randomUUID(), expectedTargetId: relation.databaseId, expectedSelection: selected },
        outcomeUnknown: false,
      };
      createAttempt.current = attempt;
      submitted = attempt;
      await onCreatePage(attempt.body);
      createAttempt.current = undefined;
      setQuery('');
      setActiveId(undefined);
      search.current?.focus({ preventScroll: true });
    } catch (error) {
      if (submitted && (!(error instanceof ApiError) || error.status === 408 || error.status >= 500))
        submitted.outcomeUnknown = true;
      setCreateError(error instanceof Error ? error.message : t('dbx.cell.relationCreateFailed'));
    } finally {
      setCreating(false);
    }
  };

  const handleSearchKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || creating || !count) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = activeIndex === -1 && step === -1 ? count - 1 : (activeIndex + step + count) % count;
      setActiveId(available[next]?.id ?? null);
      optionList.current?.children.item(next)?.scrollIntoView({ block: 'nearest' });
    }
    if (event.key === 'Enter' && (activeIndex >= 0 || normalizedQuery)) {
      event.preventDefault();
      const option = activeIndex >= 0 ? available[activeIndex] :
        available.find(({ title }) => normalizeSearch(title) === normalizedQuery) ?? available[0];
      if (option) select(option.id);
      else void create();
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
          placeholder={t(onCreatePage && linked.length === 0 ? 'dbx.cell.relationConnectOrCreate' : 'dbx.cell.relationSearch')}
          readOnly={creating}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveId(undefined); setCreateError(''); }}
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
                    <button type="button" data-relation-focus disabled={creating} className="qdb-cell-option qdb-relation-page" onClick={open}>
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
                    disabled={creating}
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
              disabled={creating}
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
              disabled={creating}
              className={`qdb-cell-option qdb-relation-page${activeIndex === index ? ' active' : ''}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => select(choice.id)}
            >
              <FileText size={15} aria-hidden="true" />
              {renderPageLabel(choice, choice.title)}
            </button>
          ))}
          {canCreate && (
            <button id={optionId(available.length)} type="button" role="option" aria-selected="false" tabIndex={-1}
              className={`qdb-cell-option qdb-cell-create${activeId === null ? ' active' : ''}`} disabled={creating}
              onMouseDown={(event) => event.preventDefault()} onClick={() => void create()}>
              {creating ? <LoaderCircle size={15} className="qdb-cell-spinner" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
              <span>{t('dbx.cell.relationCreate', { name: title })}</span>
            </button>
          )}
        </div>
        {count === 0 && <div className="qdb-cell-status-heading">{t('dbx.cell.noChoices')}</div>}
      </div>
      {createError && <p className="qdb-cell-error qdb-cell-popover-error" role="alert">{createError}</p>}
      {displayOpen && relation && onUpdateDisplay && (
        <RelationDisplaySettings key={relation.databaseId} anchor={displayTrigger} relation={relation}
          onChange={onUpdateDisplay} onClose={() => setDisplayOpen(false)} />
      )}
    </div>
  );
}
