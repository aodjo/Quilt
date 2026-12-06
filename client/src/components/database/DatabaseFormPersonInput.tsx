import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import type { DbFormPerson, DbFormResponseQuestion, DbValue } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';

export type SearchFormPeople = (query: string, signal: AbortSignal) => Promise<DbFormPerson[]>;

export function DatabaseFormPersonInput({ question, value, people, searchPeople, onChange }: {
  question: DbFormResponseQuestion;
  value: DbValue | undefined;
  people?: DbFormPerson[];
  searchPeople?: SearchFormPeople;
  onChange: (value: DbValue) => void;
}) {
  const { t } = useI18n();
  const label = useId();
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<DbFormPerson[]>([]);
  const [known, setKnown] = useState<DbFormPerson[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const selected = Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  const names = new Map([...known, ...(people ?? []), ...matches].map(({ id, name }) => [id, name]));
  const single = question.maxChoices === 1;
  const atLimit = !single && question.maxChoices !== undefined && selected.length >= question.maxChoices;
  const remove = (id: string) => onChange(selected.filter((previous) => previous !== id));

  useEffect(() => {
    if (!open || !searchPeople) return;
    const controller = new AbortController();
    setState('loading');
    const timer = window.setTimeout(() => {
      void searchPeople(query, controller.signal).then((found) => {
        if (!controller.signal.aborted) {
          setMatches(found);
          setState('ready');
        }
      }, () => { if (!controller.signal.aborted) setState('error'); });
    }, query ? 160 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [open, query, searchPeople]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (picker.current && event.target instanceof Node && !picker.current.contains(event.target)) picker.current.open = false;
    };
    document.addEventListener('pointerdown', closeOnOutsideClick, true);
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick, true);
  }, [open]);

  return <div className="qdb-form-question">
    <span id={label}>{question.label}{question.required && <span aria-hidden="true" className="qdb-form-required"> *</span>}</span>
    {question.description && <div className="qdb-form-question-notes">{question.description}</div>}
    {question.maxChoices !== undefined && <div className="qdb-form-question-notes">{t('dbx.form.chooseUpTo', { count: question.maxChoices })}</div>}
    {selected.length > 0 && <div className="qdb-form-person-selection">
      {selected.map((id) => {
        const name = names.get(id) ?? t('dbx.cell.unknownPerson');
        return <span key={id}>
          {name}
          <button type="button" className="modal-btn" aria-label={t('dbx.form.removePerson', { name })} onClick={() => remove(id)}>
            <X size={13} aria-hidden="true" />
          </button>
        </span>;
      })}
    </div>}
    {searchPeople && <details ref={picker} className="qdb-form-choice-dropdown qdb-form-people"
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
      <div className="qdb-form-people-options">
        <input ref={input} value={query} aria-label={t('dbx.form.searchPeople')} placeholder={t('dbx.form.searchPeople')}
          onChange={(event) => setQuery(event.currentTarget.value)} />
        {state === 'loading' && <p role="status">{t('common.loading')}</p>}
        {state === 'error' && <p role="alert">{t('dbx.form.peopleUnavailable')}</p>}
        {state === 'ready' && (!matches.length ? <p role="status">{t('dbx.form.peopleEmpty')}</p>
          : <div className="qdb-form-people-results">
            {matches.map((person) => <label key={person.id} className="qdb-form-check">
              <input type="checkbox" checked={selected.includes(person.id)}
                disabled={atLimit && !selected.includes(person.id)} onChange={(event) => {
                  if (!event.currentTarget.checked) remove(person.id);
                  else {
                    setKnown((previous) => [...previous.filter(({ id }) => id !== person.id), person]);
                    onChange(single ? [person.id] : [...selected, person.id]);
                  }
                }} />{person.name}
            </label>)}
          </div>)}
      </div>
    </details>}
  </div>;
}
