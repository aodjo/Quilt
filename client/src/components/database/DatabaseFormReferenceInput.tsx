import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import type { DbFormReference, DbFormResponseQuestion, DbValue } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';

export type SearchFormReferences = (query: string, signal: AbortSignal) => Promise<DbFormReference[]>;
export type SearchFormRelations = (propertyId: string, query: string, signal: AbortSignal) => Promise<DbFormReference[]>;

export function DatabaseFormReferenceInput({ question, value, references, search, onChange }: {
  question: DbFormResponseQuestion;
  value: DbValue | undefined;
  references?: DbFormReference[];
  search?: SearchFormReferences;
  onChange: (value: DbValue) => void;
}) {
  const { t } = useI18n();
  const label = useId();
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<DbFormReference[]>([]);
  const [known, setKnown] = useState<DbFormReference[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const selected = Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  const names = new Map([...known, ...(references ?? []), ...matches].map(({ id, name }) => [id, name]));
  const relation = question.type === 'relation';
  const searchLabel = t(relation ? 'dbx.form.searchRelatedPages' : 'dbx.form.searchPeople');
  const unknownReference = t(relation ? 'dbx.form.unavailableRelatedPage' : 'dbx.cell.unknownPerson');
  const rowLabel = (name: string) => name || t('common.untitled');
  const single = question.maxChoices === 1;
  const atLimit = !single && question.maxChoices !== undefined && selected.length >= question.maxChoices;
  const remove = (id: string) => onChange(selected.filter((previous) => previous !== id));

  useEffect(() => {
    if (!open || !search) return;
    const controller = new AbortController();
    setState('loading');
    const timer = window.setTimeout(() => {
      void search(query, controller.signal).then((found) => {
        if (!controller.signal.aborted) {
          setMatches(found);
          setState('ready');
        }
      }, () => { if (!controller.signal.aborted) setState('error'); });
    }, query ? 160 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [open, query, search]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (picker.current && event.target instanceof Node && !picker.current.contains(event.target)) picker.current.open = false;
    };
    document.addEventListener('click', closeOnOutsideClick, true);
    return () => document.removeEventListener('click', closeOnOutsideClick, true);
  }, [open]);

  return <div className="qdb-form-question">
    <span id={label}>{question.label}{question.required && <span aria-hidden="true" className="qdb-form-required"> *</span>}</span>
    {question.description && <div className="qdb-form-question-notes">{question.description}</div>}
    {question.maxChoices !== undefined && <div className="qdb-form-question-notes">{t('dbx.form.chooseUpTo', { count: question.maxChoices })}</div>}
    {selected.length > 0 && <div className="qdb-form-reference-selection">
      {selected.map((id) => {
        const name = rowLabel(names.get(id) ?? unknownReference);
        return <span key={id}>
          {name}
          <button type="button" className="modal-btn" aria-label={t('dbx.form.removeReference', { name })} onClick={() => remove(id)}>
            <X size={13} aria-hidden="true" />
          </button>
        </span>;
      })}
    </div>}
    {search && <details ref={picker} className="qdb-form-choice-dropdown" data-form-reference={question.type}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) input.current?.focus();
        else setQuery('');
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        event.stopPropagation();
        event.preventDefault();
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }}>
      <summary aria-describedby={label}><span>{t('dbx.form.choose')}</span><ChevronDown size={15} aria-hidden="true" /></summary>
      <div className="qdb-form-reference-options">
        <input ref={input} value={query} aria-label={searchLabel} placeholder={searchLabel}
          onChange={(event) => setQuery(event.currentTarget.value)} />
        {state === 'loading' && <p role="status">{t('common.loading')}</p>}
        {state === 'error' && <p role="alert">{t(relation ? 'dbx.form.relatedPagesUnavailable' : 'dbx.form.peopleUnavailable')}</p>}
        {state === 'ready' && (!matches.length ? <p role="status">{t(relation ? 'dbx.form.relatedPagesEmpty' : 'dbx.form.peopleEmpty')}</p>
          : <div className="qdb-form-reference-results">
            {matches.map((reference) => <label key={reference.id} className="qdb-form-check">
              <input type="checkbox" checked={selected.includes(reference.id)}
                disabled={atLimit && !selected.includes(reference.id)} onChange={(event) => {
                  if (!event.currentTarget.checked) remove(reference.id);
                  else {
                    setKnown((previous) => [...previous.filter(({ id }) => id !== reference.id), reference]);
                    onChange(single ? [reference.id] : [...selected, reference.id]);
                  }
                }} />{rowLabel(reference.name)}
            </label>)}
          </div>)}
      </div>
    </details>}
  </div>;
}
