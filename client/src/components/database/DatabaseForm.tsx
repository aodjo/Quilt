import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, ExternalLink, Link2, Plus, Trash2 } from 'lucide-react';
import { useParams } from 'react-router-dom';
import {
  getDatabaseForm, getDatabaseFormSharing, getPublicDatabaseForm, setDatabaseFormSharing,
  submitDatabaseForm, submitPublicDatabaseForm,
} from '../../lib/api';
import { databaseFormResponsePath, publicDatabaseFormResponsePath } from '../../lib/databaseFormPath';
import { useI18n } from '../../i18n';
import { databaseFormResponseSchema, supportsDatabaseFormQuestion } from '../../../../worker/src/lib/database-form';
import { DATABASE_FORM_PROPERTY_TYPES } from '../../../../worker/src/lib/database-types';
import type {
  DbData, DbFormAudience, DbFormPropertyType, DbFormQuestion, DbFormResponseQuestion, DbFormResponseSchema,
  DbFormSharing, DbFormView, DbProperty, DbValue, DbView,
} from '../../../../worker/src/lib/database-types';
import './database-form.css';

type NewQuestionProperty = Pick<DbProperty, 'id' | 'type' | 'name'>;
type SaveForm = (form: DbFormView, newProperties: NewQuestionProperty[]) => Promise<unknown>;
const newQuestionTypes = DATABASE_FORM_PROPERTY_TYPES.filter((type) => !['title', 'select', 'multi_select'].includes(type));
const audiences = ['closed', 'workspace', 'public'] as const;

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

function ResponseForm({ schema, onSubmit, anonymous }: {
  schema: DbFormResponseSchema;
  onSubmit?: (id: string, answers: Record<string, DbValue>) => Promise<unknown>;
  anonymous?: boolean;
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
    {anonymous && <p className="qdb-form-hint">{t('dbx.form.anonymous')}</p>}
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

function FormSharingDialog({ databaseId, viewId, onClose }: { databaseId: string; viewId: string; onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const audienceId = useId();
  const [sharing, setSharing] = useState<DbFormSharing>();
  const [draft, setDraft] = useState<DbFormAudience>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    if (!dialog.current?.open) dialog.current?.showModal();
    void getDatabaseFormSharing(databaseId, viewId, controller.signal).then((settings) => {
      if (!controller.signal.aborted) setSharing(settings);
    }, () => {
      if (!controller.signal.aborted) setError(t('dbx.form.unavailable'));
    });
    return () => controller.abort();
  }, [databaseId, viewId, t]);

  const audience = draft ?? sharing?.audience;
  const changed = sharing && audience !== sharing.audience;
  const href = changed ? undefined : sharing?.audience === 'workspace' ? databaseFormResponsePath(databaseId, viewId)
    : sharing?.publicToken ? publicDatabaseFormResponsePath(sharing.publicToken) : undefined;

  async function save() {
    if (!audience || !changed) return;
    setBusy(true);
    setError('');
    try {
      const saved = await setDatabaseFormSharing(databaseId, viewId, audience);
      setSharing(saved);
      setDraft(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return <dialog className="qdb-form-sharing" ref={dialog} aria-labelledby={heading} onClose={onClose}>
    <h2 id={heading}>{t('dbx.form.share')}</h2>
    {sharing ? <div className="qdb-form-question">
      <label htmlFor={audienceId}>{t('dbx.form.audience')}</label>
      <select id={audienceId} disabled={!sharing.canChange || busy} value={audience} onChange={(event) => {
        setDraft(audiences.find((option) => option === event.target.value));
        setCopied(false);
      }}>
        {audiences.map((option) => <option key={option} value={option}>{t(`dbx.form.audience.${option}`)}</option>)}
      </select>
    </div> : !error && <p role="status">{t('common.loading')}</p>}
    {audience === 'public' && <p className="qdb-form-hint">{t('dbx.form.anonymous')}</p>}
    {href && <div className="qdb-form-actions">
      <a className="modal-btn" href={href} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} />{t('dbx.form.open')}</a>
      <button type="button" className="modal-btn" onClick={() => {
        void navigator.clipboard.writeText(new URL(href, location.origin).href)
          .then(() => setCopied(true)).catch(() => setError(t('dbx.saveFailed')));
      }}><Link2 size={14} />{t('dbx.form.copyLink')}</button>
    </div>}
    {copied && <p role="status">{t('dbx.form.copied')}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="qdb-form-actions qdb-form-sharing-footer">
      <button type="button" className="modal-btn" onClick={() => dialog.current?.close()}>{t('dbx.close')}</button>
      {sharing?.canChange && <button type="button" className="modal-btn primary" disabled={!changed || busy}
        onClick={() => void save()}>{t('dbx.form.saveSharing')}</button>}
    </div>
  </dialog>;
}

function FormSharing({ databaseId, viewId }: { databaseId: string; viewId: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="modal-btn" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t('dbx.form.share')}</button>
    {open && <FormSharingDialog databaseId={databaseId} viewId={viewId} onClose={() => setOpen(false)} />}
  </>;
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
      <FormSharing databaseId={databaseId} viewId={view.id} />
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
    </fieldset>}
  </section>;
}

export function DatabaseFormView({ databaseId, data, view, onSave }: {
  databaseId: string; data: DbData; view: DbView; onSave?: SaveForm;
}) {
  if (onSave) return <FormEditor databaseId={databaseId} data={data} view={view} onSave={onSave} />;
  return <div className="qdb-form-editor">
    <FormSharing databaseId={databaseId} viewId={view.id} />
  </div>;
}

export function DatabaseFormPage() {
  const { databaseId = '', viewId = '', publicToken } = useParams();
  const { t } = useI18n();
  const [result, setResult] = useState<{ key: string; schema?: DbFormResponseSchema }>();
  const key = publicToken ?? `${databaseId}:${viewId}`;
  useEffect(() => {
    const controller = new AbortController();
    const load = publicToken ? getPublicDatabaseForm(publicToken, controller.signal) : getDatabaseForm(databaseId, viewId, controller.signal);
    void load.then((schema) => {
      if (!controller.signal.aborted) setResult({ key, schema });
    }, () => {
      if (!controller.signal.aborted) setResult({ key });
    });
    return () => controller.abort();
  }, [databaseId, viewId, publicToken, key]);
  return <main className="qdb-form-page">
    {result?.key !== key ? <p role="status">{t('common.loading')}</p>
      : result.schema ? <ResponseForm key={key} schema={result.schema} anonymous={!!publicToken}
        onSubmit={(id, answers) => publicToken ? submitPublicDatabaseForm(publicToken, id, answers)
          : submitDatabaseForm(databaseId, viewId, id, answers)} />
      : <p role="alert">{t('dbx.form.unavailable')}</p>}
  </main>;
}
