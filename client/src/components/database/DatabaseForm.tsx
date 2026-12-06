import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, ExternalLink, Link2, Plus, Trash2 } from 'lucide-react';
import { useParams } from 'react-router-dom';
import { getDatabaseForm, submitDatabaseForm } from '../../lib/api';
import { databaseFormResponsePath } from '../../lib/databaseFormPath';
import { useI18n } from '../../i18n';
import { databaseFormResponseSchema, supportsDatabaseFormQuestion } from '../../../../worker/src/lib/database-form';
import { DATABASE_FORM_PROPERTY_TYPES } from '../../../../worker/src/lib/database-types';
import type {
  DbData, DbFormPropertyType, DbFormQuestion, DbFormResponseQuestion, DbFormResponseSchema, DbFormView, DbProperty, DbValue, DbView,
} from '../../../../worker/src/lib/database-types';
import './database-form.css';

type NewQuestionProperty = Pick<DbProperty, 'id' | 'type' | 'name'>;
type SaveForm = (form: DbFormView, newProperties: NewQuestionProperty[]) => Promise<unknown>;
const newQuestionTypes = DATABASE_FORM_PROPERTY_TYPES.filter((type) => !['title', 'select', 'multi_select'].includes(type));

function QuestionInput({ question, value, onChange }: {
  question: DbFormResponseQuestion;
  value: DbValue | undefined;
  onChange: (value: DbValue) => void;
}) {
  const { t } = useI18n();
  const inputId = useId();
  const label = <>{question.label}{question.required && <span aria-hidden="true" className="qdb-form-required"> *</span>}</>;
  if (question.type === 'multi_select') {
    const values = Array.isArray(value) ? value : [];
    return <fieldset className="qdb-form-question">
      <legend>{label}</legend>
      {question.options?.map((option) => <label className="qdb-form-check" key={option.id}>
        <input type="checkbox" checked={values.includes(option.id)}
          onChange={(event) => onChange(event.target.checked ? [...values, option.id] : values.filter((id) => id !== option.id))} />
        {option.name}
      </label>)}
    </fieldset>;
  }
  return <div className="qdb-form-question">
    <label htmlFor={inputId}>{label}</label>
    {question.type === 'checkbox' ? <select id={inputId} value={typeof value === 'boolean' ? String(value) : ''}
      required={question.required} onChange={(event) => onChange(event.target.value ? event.target.value === 'true' : null)}>
      <option value="">{t('dbx.form.choose')}</option>
      <option value="true">{t('dbx.form.yes')}</option>
      <option value="false">{t('dbx.form.no')}</option>
    </select> : question.type === 'select' ? <select id={inputId} value={String(value ?? '')}
      required={question.required} onChange={(event) => onChange(event.target.value || null)}>
      <option value="">{t('dbx.form.choose')}</option>
      {question.options?.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
    </select> : question.type === 'text' ? <textarea id={inputId} maxLength={20000} value={String(value ?? '')}
      required={question.required} onChange={(event) => onChange(event.target.value)} />
    : <input id={inputId} type={question.type === 'title' ? 'text' : question.type === 'phone_number' ? 'tel' : question.type}
      maxLength={question.type === 'title' ? 1000 : 20000} required={question.required} value={String(value ?? '')}
      step={question.type === 'number' ? 'any' : undefined} onChange={(event) => {
        const input = event.target;
        onChange(question.type === 'number' ? input.value ? input.valueAsNumber : null : input.value);
      }} />}
  </div>;
}

function ResponseForm({ schema, onSubmit }: {
  schema: DbFormResponseSchema;
  onSubmit?: (id: string, answers: Record<string, DbValue>) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<string, DbValue>>({});
  const [status, setStatus] = useState<'writing' | 'sending' | 'sent'>('writing');
  const [error, setError] = useState('');
  const attemptId = useRef<string>(undefined);
  const pending = useRef(false);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onSubmit || pending.current) return;
    const missing = schema.questions.find(({ required, propertyId }) => {
      const answer = answers[propertyId];
      return required && (answer == null || (typeof answer === 'string' && !answer.trim()) ||
        (Array.isArray(answer) && !answer.length));
    });
    if (missing) {
      setError(t('dbx.form.requiredMissing', { question: missing.label }));
      return;
    }
    pending.current = true;
    attemptId.current ??= crypto.randomUUID();
    setStatus('sending');
    setError('');
    try {
      await onSubmit(attemptId.current, answers);
      setStatus('sent');
    } catch (failure) {
      setStatus('writing');
      setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally {
      pending.current = false;
    }
  }

  return <section className="qdb-form-response">
    <h1>{schema.title || t('dbx.layout.form')}</h1>
    {schema.description && <p className="qdb-form-description">{schema.description}</p>}
    {!onSubmit && <p className="qdb-form-hint">{t('dbx.form.previewNotice')}</p>}
    {status === 'sent' ? <>
      <p role="status">{t('dbx.form.submitted')}</p>
      <button type="button" className="modal-btn" onClick={() => {
        attemptId.current = undefined;
        setAnswers({});
        setStatus('writing');
      }}>{t('dbx.form.submitAnother')}</button>
    </> : <form onSubmit={(event) => void send(event)}>
      <fieldset className="qdb-form-fields" disabled={status === 'sending'}>
        {schema.questions.map((question) => <QuestionInput key={question.propertyId} question={question}
          value={answers[question.propertyId]} onChange={(value) => {
            attemptId.current = undefined;
            setError('');
            setAnswers((previous) => ({ ...previous, [question.propertyId]: value }));
          }} />)}
      </fieldset>
      {!schema.questions.length && <p>{t('dbx.form.empty')}</p>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="modal-btn primary" disabled={!onSubmit || !schema.questions.length || status === 'sending'}>
        {t('dbx.form.submit')}
      </button>
    </form>}
  </section>;
}

function FormEditor({ databaseId, data, view, onSave }: {
  databaseId: string;
  data: DbData;
  view: DbView;
  onSave: SaveForm;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<DbFormView>();
  const [newProperties, setNewProperties] = useState<NewQuestionProperty[]>([]);
  const [newQuestion, setNewQuestion] = useState<{ name: string; type: DbFormPropertyType }>();
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const form = draft ?? view.form ?? { questions: [] };
  const properties = [...data.schema.properties, ...newProperties];
  const schema = databaseFormResponseSchema({ ...view, form }, properties, data.title);
  const eligible = properties.filter(({ type }) => supportsDatabaseFormQuestion(type));
  const available = eligible.filter(({ id }) => !form.questions.some(({ propertyId }) => propertyId === id));
  const href = databaseFormResponsePath(databaseId, view.id);

  const change = (patch: Partial<DbFormView>) => {
    setNotice('');
    setError('');
    setDraft({ ...form, ...patch });
  };
  const updateQuestion = (propertyId: string, patch: Partial<DbFormQuestion>) =>
    change({ questions: form.questions.map((question) => question.propertyId === propertyId ? { ...question, ...patch } : question) });
  const moveQuestion = (from: number, to: number) => {
    const questions = [...form.questions];
    [questions[from], questions[to]] = [questions[to]!, questions[from]!];
    change({ questions });
  };
  function addQuestionProperty() {
    if (!newQuestion?.name.trim()) return;
    const property = { ...newQuestion, name: newQuestion.name.trim(), id: crypto.randomUUID() };
    setNewProperties([...newProperties, property]);
    change({ questions: [...form.questions, { propertyId: property.id }] });
    setNewQuestion(undefined);
  }
  async function save() {
    setBusy(true);
    setError('');
    try {
      await onSave(form, newProperties);
      setDraft(undefined);
      setNewProperties([]);
      setNotice(t('dbx.form.saved'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  }
  return <section className="qdb-form-editor">
    <div className="qdb-form-actions">
      <button className="modal-btn" type="button" aria-pressed={preview} onClick={() => setPreview(!preview)}>
        {t(preview ? 'dbx.form.editor' : 'dbx.form.preview')}
      </button>
      {view.form?.workspaceResponses && <>
        <a className="modal-btn" href={href} target="_blank" rel="noopener"><ExternalLink size={14} />{t('dbx.form.open')}</a>
        <button type="button" className="modal-btn" onClick={() => {
          void navigator.clipboard.writeText(new URL(href, location.origin).href)
            .then(() => setNotice(t('dbx.form.copied'))).catch(() => setError(t('dbx.saveFailed')));
        }}><Link2 size={14} />{t('dbx.form.copyLink')}</button>
      </>}
      <button type="button" className="modal-btn primary" disabled={!draft || busy} onClick={() => void save()}>
        {t('dbx.form.save')}
      </button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {preview ? <ResponseForm schema={schema} /> : <fieldset className="qdb-form-fields" disabled={busy}>
      <label className="qdb-form-question">{t('dbx.form.title')}
        <input value={form.title ?? ''} placeholder={data.title} maxLength={200} onChange={(event) => change({ title: event.target.value })} />
      </label>
      <label className="qdb-form-question">{t('dbx.form.description')}
        <textarea value={form.description ?? ''} maxLength={4000} onChange={(event) => change({ description: event.target.value })} />
      </label>
      <ol className="qdb-form-question-list">
        {form.questions.map(({ propertyId, label, required }, index) => {
          const property = eligible.find(({ id }) => id === propertyId);
          if (!property) return null;
          return <li className="qdb-form-question-card" key={propertyId}>
            <div className="qdb-form-card-title">
              <span>{property.name}</span>
              <div className="qdb-form-actions">
                <button className="modal-btn" type="button" title={t('dbx.form.moveUp')} aria-label={t('dbx.form.moveUp')}
                  disabled={index === 0} onClick={() => moveQuestion(index, index - 1)}><ArrowUp size={15} /></button>
                <button className="modal-btn" type="button" title={t('dbx.form.moveDown')} aria-label={t('dbx.form.moveDown')}
                  disabled={index === form.questions.length - 1} onClick={() => moveQuestion(index, index + 1)}><ArrowDown size={15} /></button>
                <button className="modal-btn" type="button" title={t('dbx.form.removeQuestion')} aria-label={t('dbx.form.removeQuestion')}
                  onClick={() => {
                    setNewProperties(newProperties.filter(({ id }) => id !== propertyId));
                    change({ questions: form.questions.filter((question) => question.propertyId !== propertyId) });
                  }}>
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
            <label className="qdb-form-question">{t('dbx.form.questionLabel')}
              <input value={label ?? ''} placeholder={property.name} maxLength={500}
                onChange={(event) => updateQuestion(propertyId, { label: event.target.value })} />
            </label>
            <label className="qdb-form-check"><input type="checkbox" checked={!!required}
              onChange={(event) => updateQuestion(propertyId, { required: event.target.checked || undefined })} />{t('dbx.form.required')}</label>
          </li>;
        })}
      </ol>
      {!!available.length && <label className="qdb-form-question">
        <span><Plus size={14} /> {t('dbx.form.addQuestion')}</span>
        <select value="" onChange={(event) => {
          if (event.target.value) change({ questions: [...form.questions, { propertyId: event.target.value }] });
        }}>
          <option value="">{t('dbx.form.choose')}</option>
          {available.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>}
      {newQuestion ? <div className="qdb-form-question-card">
        <label className="qdb-form-question">{t('dbx.form.newQuestionName')}
          <input value={newQuestion.name} maxLength={200} onChange={(event) => setNewQuestion({ ...newQuestion, name: event.target.value })} />
        </label>
        <label className="qdb-form-question">{t('dbx.form.newQuestionType')}
          <select value={newQuestion.type} onChange={(event) => {
            const type = newQuestionTypes.find((option) => option === event.target.value);
            if (type) setNewQuestion({ ...newQuestion, type });
          }}>
            {newQuestionTypes.map((type) => <option key={type} value={type}>{t(`dbx.property.type.${type}`)}</option>)}
          </select>
        </label>
        <div className="qdb-form-actions">
          <button type="button" className="modal-btn" onClick={() => setNewQuestion(undefined)}>{t('dbx.cancel')}</button>
          <button type="button" className="modal-btn primary" disabled={!newQuestion.name.trim()} onClick={addQuestionProperty}>
            {t('dbx.form.createQuestion')}
          </button>
        </div>
      </div> : <div className="qdb-form-actions">
        <button type="button" className="modal-btn" onClick={() => setNewQuestion({ name: '', type: 'text' })}>
          <Plus size={14} />{t('dbx.form.createQuestion')}
        </button>
      </div>}
      <label className="qdb-form-check"><input type="checkbox" checked={!!form.workspaceResponses}
        onChange={(event) => change({ workspaceResponses: event.target.checked || undefined })} />{t('dbx.form.share')}</label>
    </fieldset>}
  </section>;
}

export function DatabaseFormView({ databaseId, data, view, onSave }: {
  databaseId: string; data: DbData; view: DbView; onSave?: SaveForm;
}) {
  const { t } = useI18n();
  if (onSave) return <FormEditor databaseId={databaseId} data={data} view={view} onSave={onSave} />;
  return <div className="qdb-form-editor">
    {view.form?.workspaceResponses
      ? <a className="modal-btn" href={databaseFormResponsePath(databaseId, view.id)}>{t('dbx.form.open')}</a>
      : <p>{t('dbx.form.unavailable')}</p>}
  </div>;
}

export function DatabaseFormPage() {
  const { databaseId = '', viewId = '' } = useParams();
  const { t } = useI18n();
  const [result, setResult] = useState<{ key: string; schema?: DbFormResponseSchema }>();
  const key = `${databaseId}:${viewId}`;
  useEffect(() => {
    const controller = new AbortController();
    void getDatabaseForm(databaseId, viewId, controller.signal).then((schema) => setResult({ key, schema }), () => {
      if (!controller.signal.aborted) setResult({ key });
    });
    return () => controller.abort();
  }, [databaseId, viewId, key]);
  return <main className="qdb-form-page">
    {result?.key !== key ? <p role="status">{t('common.loading')}</p>
      : result.schema ? <ResponseForm key={key} schema={result.schema}
        onSubmit={(id, answers) => submitDatabaseForm(databaseId, viewId, id, answers)} />
      : <p role="alert">{t('dbx.form.unavailable')}</p>}
  </main>;
}
