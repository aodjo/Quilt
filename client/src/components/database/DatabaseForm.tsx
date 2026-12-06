import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, Copy, ExternalLink, GitBranch, Link2, Paperclip, Plus, Trash2 } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import {
  ApiError, getDatabaseForm, getDatabaseFormEmailPreference, getDatabaseFormSharing, getPublicDatabaseForm,
  setDatabaseFormEmailPreference, setDatabaseFormSharing,
  searchDatabaseFormPeople, searchDatabaseFormRelations, submitDatabaseForm, submitPublicDatabaseForm, uploadDatabaseFormFile,
} from '../../lib/api';
import { databaseFormResponsePath, publicDatabaseFormResponsePath } from '../../lib/databaseFormPath';
import { formFileUrls, stageSelectedFormFiles, type FormFileUploadCache } from '../../lib/databaseFormFiles';
import { useI18n } from '../../i18n';
import { duplicatePropertyName } from '../../../../worker/src/lib/database';
import { formUploadName, MAX_FORM_FILE_BYTES, MAX_FORM_FILES_PER_QUESTION } from '../../../../worker/src/lib/database-form-files';
import { DATABASE_FORM_QUESTION_TYPES, databaseFormChoiceDisplay, databaseFormResponseSchema, isDatabaseFormChoice, newDatabaseFormQuestion,
  orderDatabaseFormQuestions, supportsDatabaseFormQuestion, supportsPublicFormQuestion, visibleDatabaseFormQuestions } from '../../../../worker/src/lib/database-form';
import {
  DATABASE_FORM_SUBMISSION_ACCESS, DATABASE_OPTION_COLORS,
  MAX_DATABASE_PROPERTY_NAME_LENGTH, MAX_DATABASE_PROPERTY_OPTIONS,
} from '../../../../worker/src/lib/database-types';
import type {
  DbData, DbFormChoiceDisplay, DbFormEmailPreference, DbFormNewProperty, DbFormPropertyEdit, DbFormPropertyType, DbFormReference,
  DbFormQuestion, DbFormQuestionCondition,
  DbFormResponseQuestion, DbFormResponseSchema, DbFormSharing, DbFormSubmitResult, DbFormSubmitScreen,
  DbFormView, DbOption, DbValue, DbView,
} from '../../../../worker/src/lib/database-types';
import { DatabaseFormReferenceInput, type SearchFormReferences, type SearchFormRelations } from './DatabaseFormReferenceInput';
import { DatabaseFormAppearance, DatabaseFormCover, DatabaseFormIcon } from './DatabaseFormAppearance';
import { DatabaseFormSettings } from './DatabaseFormSettings';
import { DatabasePlaceInput } from './DatabasePlaceInput';
import './database-form.css';

type SaveForm = (form: DbFormView, newProperties: DbFormNewProperty[], propertyEdits: DbFormPropertyEdit[]) => Promise<unknown>;
const newQuestionTypes = DATABASE_FORM_QUESTION_TYPES;
const audiences = ['closed', 'workspace', 'public'] as const;
const sameCondition = (a: DbFormQuestionCondition | undefined, b: DbFormQuestionCondition) =>
  a?.propertyId === b.propertyId && a.optionId === b.optionId;

interface FormQuestionInputProps {
  question: DbFormResponseQuestion;
  value: DbValue | undefined;
  onChange: (value: DbValue) => void;
  files?: File[];
  onFilesChange?: (files: File[]) => void;
  people?: DbFormReference[];
  relatedPages?: DbFormReference[];
  searchPeople?: SearchFormReferences;
  searchRelatedPages?: SearchFormRelations;
  publicToken?: string;
}

export function FormFileLinks({ value, onRemove }: { value: DbValue | undefined; onRemove?: (values: string[]) => void }) {
  const { t } = useI18n();
  const values = formFileUrls(value);
  if (!values.length) return <span>—</span>;
  return <ul className="qdb-form-files">{values.map((url) => {
    const key = url.split('/').at(-1) ?? url;
    const name = formUploadName(key) ?? key;
    return <li key={url}>
      <a href={url} target="_blank" rel="noopener noreferrer"><Paperclip size={14} aria-hidden="true" />{name}</a>
      {onRemove && <button type="button" className="modal-btn" aria-label={t('dbx.form.removeAttachment', { name })}
        onClick={() => onRemove(values.filter((entry) => entry !== url))}><Trash2 size={14} /></button>}
    </li>;
  })}</ul>;
}

function FileQuestionInput({ question, value, files = [], onFilesChange, onChange }: FormQuestionInputProps) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const [error, setError] = useState('');
  const fileCount = formFileUrls(value).length + files.length;
  return <div className="qdb-form-question">
    <label htmlFor={onFilesChange ? inputId : undefined}>{question.label}{question.required && <span aria-hidden="true"> *</span>}</label>
    {question.description && <div className="qdb-form-question-notes">{question.description}</div>}
    {(!onFilesChange || formFileUrls(value).length > 0) && <FormFileLinks value={value} onRemove={onChange} />}
    {onFilesChange && <>
      <input id={inputId} ref={input} type="file" multiple hidden aria-required={question.required} onChange={(event) => {
        const selected = [...(event.currentTarget.files ?? [])];
        event.currentTarget.value = '';
        if (selected.some((file) => !file.size || file.size > MAX_FORM_FILE_BYTES)) {
          setError(t('dbx.form.fileSizeError'));
          return;
        }
        if (fileCount + selected.length > MAX_FORM_FILES_PER_QUESTION) {
          setError(t('dbx.form.fileCountError'));
          return;
        }
        setError('');
        onFilesChange([...files, ...selected]);
      }} />
      <div className="qdb-form-actions">
        <button type="button" className="modal-btn" disabled={fileCount >= MAX_FORM_FILES_PER_QUESTION}
          onClick={() => input.current?.click()}><Paperclip size={14} aria-hidden="true" />{t('dbx.form.uploadFile')}</button>
        <span className="qdb-form-hint">{t('dbx.form.fileLimits')}</span>
      </div>
      {!!files.length && <ul className="qdb-form-files">{files.map((file, index) => <li key={index}>
        <span>{file.name}</span>
        <button type="button" className="modal-btn" aria-label={t('dbx.form.removeAttachment', { name: file.name })}
          onClick={() => { setError(''); onFilesChange(files.filter((_, i) => i !== index)); }}><Trash2 size={14} /></button>
      </li>)}</ul>}
      {error && <p role="alert">{error}</p>}
    </>}
  </div>;
}

function ChoiceQuestionInput({ question, value, onChange }: FormQuestionInputProps) {
  const { t } = useI18n();
  const inputId = useId();
  const popup = useRef<HTMLDetailsElement>(null);
  const options = question.options ?? [];
  const multiple = question.type === 'multi_select';
  const single = !multiple || question.maxChoices === 1;
  const display = databaseFormChoiceDisplay(question.type, question.choiceDisplay);
  const selected = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const notesId = question.description || question.maxChoices ? `${inputId}-notes` : undefined;
  const label = <>{question.label}{question.required && <span aria-hidden="true" className="qdb-form-required"> *</span>}</>;
  const selectOne = (id: string) => onChange(multiple ? id ? [id] : [] : id || null);
  const notes = notesId && <div className="qdb-form-question-notes" id={notesId}>
    {question.description && <div>{question.description}</div>}
    {question.maxChoices !== undefined && <div>{t('dbx.form.chooseUpTo', { count: question.maxChoices })}</div>}
  </div>;

  useEffect(() => {
    const details = popup.current;
    if (!details) return;
    const outside = (event: PointerEvent) => {
      if (details.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [display, single]);

  if (display === 'dropdown' && single) {
    return <div className="qdb-form-question">
      <label htmlFor={inputId}>{label}</label>
      {notes}
      <select id={inputId} value={String(selected[0] ?? '')} required={question.required} aria-describedby={notesId}
        onChange={(event) => selectOne(event.currentTarget.value)}>
        <option value="">{t('dbx.form.choose')}</option>
        {options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
    </div>;
  }

  const atLimit = !single && question.maxChoices !== undefined && selected.length >= question.maxChoices;
  const choices = options.map(({ id, name }) => {
    const checked = selected.includes(id);
    return <label className="qdb-form-check" key={id}>
      <input type={single ? 'radio' : 'checkbox'} name={single ? inputId : undefined} checked={checked}
        disabled={atLimit && !checked} required={single && question.required} onChange={(event) => {
          if (single) return selectOne(id);
          if (!event.currentTarget.checked) onChange(selected.filter((option) => option !== id));
          else if (!atLimit) onChange([...selected, id]);
        }} />
      {name}
    </label>;
  });
  return <fieldset className="qdb-form-question" aria-describedby={notesId}>
    <legend>{label}</legend>
    {notes}
    {display === 'dropdown' ? <details ref={popup} className="qdb-form-choice-dropdown" onKeyDown={(event) => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }} onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
    }}>
      <summary>
        <span>{options.filter(({ id }) => selected.includes(id)).map(({ name }) => name).join(', ') || t('dbx.form.choose')}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </summary>
      <div className="qdb-form-choice-options">{choices}</div>
    </details> : choices}
    {single && !question.required && selected.length > 0 && <button type="button" className="modal-btn qdb-form-clear-choice"
      onClick={() => selectOne('')}>{t('dbx.form.clearChoice')}</button>}
  </fieldset>;
}

export function QuestionInput({ question, value, onChange, files, onFilesChange,
  people, relatedPages, searchPeople, searchRelatedPages, publicToken }: FormQuestionInputProps) {
  const { t } = useI18n();
  const inputId = useId();
  const searchRelation = useCallback((query: string, signal: AbortSignal) =>
    searchRelatedPages?.(question.propertyId, query, signal) ?? Promise.resolve([]), [searchRelatedPages, question.propertyId]);
  if (question.type === 'file') return <FileQuestionInput {...{ question, value, onChange, files, onFilesChange }} />;
  if (question.type === 'person' || question.type === 'relation') return <DatabaseFormReferenceInput question={question}
    value={value} onChange={onChange} references={question.type === 'person' ? people : relatedPages}
    search={question.type === 'person' ? searchPeople : searchRelatedPages && searchRelation} />;
  if (isDatabaseFormChoice(question.type)) return <ChoiceQuestionInput question={question} value={value} onChange={onChange} />;
  const descriptionId = question.description ? `${inputId}-notes` : undefined;
  return <div className="qdb-form-question">
    <label htmlFor={inputId}>{question.label}{question.required && <span aria-hidden="true" className="qdb-form-required"> *</span>}</label>
    {question.description && <div className="qdb-form-question-notes" id={descriptionId}>{question.description}</div>}
    {question.type === 'place' ? <DatabasePlaceInput id={inputId} value={value} onChange={onChange} publicToken={publicToken} descriptionId={descriptionId} />
    : question.type === 'checkbox' ? <select id={inputId} value={typeof value === 'boolean' ? String(value) : ''}
      required={question.required} aria-describedby={descriptionId} onChange={(event) => onChange(event.target.value ? event.target.value === 'true' : null)}>
      <option value="">{t('dbx.form.choose')}</option>
      <option value="true">{t('dbx.form.yes')}</option>
      <option value="false">{t('dbx.form.no')}</option>
    </select> : question.type === 'text' && question.longAnswer !== false ? <textarea id={inputId} maxLength={20000} value={String(value ?? '')}
      required={question.required} aria-describedby={descriptionId} onChange={(event) => onChange(event.target.value)} />
    : <input id={inputId} type={question.type === 'title' ? 'text' : question.type === 'phone_number' ? 'tel' : question.type}
      maxLength={question.type === 'title' ? 1000 : 20000} required={question.required} value={String(value ?? '')}
      step={question.type === 'number' ? 'any' : undefined} aria-describedby={descriptionId} onChange={(event) => {
        const input = event.target;
        onChange(question.type === 'number' ? input.value ? input.valueAsNumber : null : input.value);
      }} />}
  </div>;
}

function ResponseForm({ schema, onSubmit, onUpload, searchPeople, searchRelatedPages, publicToken }: {
  schema: DbFormResponseSchema;
  onSubmit?: (id: string, answers: Record<string, DbValue>) => Promise<DbFormSubmitResult>;
  onUpload?: (id: string, propertyId: string, file: File) => Promise<{ url: string }>;
  searchPeople?: SearchFormReferences;
  searchRelatedPages?: SearchFormRelations;
  publicToken?: string;
}) {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<string, DbValue>>({});
  const [filesByProperty, setFilesByProperty] = useState<Record<string, File[]>>({});
  const [status, setStatus] = useState<'writing' | 'sending' | 'sent'>('writing');
  const [responsePageId, setResponsePageId] = useState<string>();
  const [error, setError] = useState('');
  const attemptId = useRef<string>(undefined);
  const uploaded = useRef<FormFileUploadCache>(new WeakMap());
  const pending = useRef(false);
  const submitScreen = schema.submitScreen;
  const questions = visibleDatabaseFormQuestions(schema.questions, answers);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onSubmit || pending.current) return;
    const missing = questions.find(({ required, propertyId, type }) => {
      if (type === 'file') return required && !filesByProperty[propertyId]?.length;
      const answer = answers[propertyId];
      return required && (answer == null || (typeof answer === 'string' && !answer.trim()) ||
        (Array.isArray(answer) && !answer.length));
    });
    if (missing) {
      setError(t('dbx.form.requiredMissing', { question: missing.label }));
      return;
    }
    pending.current = true;
    const submissionId = attemptId.current ??= crypto.randomUUID();
    setStatus('sending');
    setError('');
    try {
      const visibleAnswers = Object.fromEntries(questions.filter(({ propertyId }) => Object.hasOwn(answers, propertyId))
        .map(({ propertyId }) => [propertyId, answers[propertyId]]));
      if (onUpload) for (const { propertyId, type } of questions) {
        const files = filesByProperty[propertyId];
        if (type !== 'file' || !files?.length) continue;
        visibleAnswers[propertyId] = await stageSelectedFormFiles(files, uploaded.current, submissionId, propertyId,
          (file) => onUpload(submissionId, propertyId, file));
      }
      const submitted = await onSubmit(submissionId, visibleAnswers);
      setResponsePageId(submitted.responsePageId);
      setStatus('sent');
    } catch (failure) {
      setStatus('writing');
      if (failure instanceof ApiError && (failure.details as { code?: string } | undefined)?.code === 'form_attachment_unavailable') {
        attemptId.current = undefined;
        setError(t('dbx.form.expiredAttachment'));
      } else setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally {
      pending.current = false;
    }
  }

  return <section className="qdb-form-response">
    {schema.cover && <DatabaseFormCover cover={schema.cover} />}
    {schema.icon && <DatabaseFormIcon icon={schema.icon} />}
    <h1>{schema.title || t('dbx.layout.form')}</h1>
    {schema.description && <p className="qdb-form-description">{schema.description}</p>}
    {!onSubmit && <p className="qdb-form-hint">{t('dbx.form.previewNotice')}</p>}
    {schema.responseIdentity?.kind === 'anonymous' && <p className="qdb-form-hint">{t('dbx.form.anonymous')}</p>}
    {schema.responseIdentity?.kind === 'named' && <p className="qdb-form-hint">
      {t('dbx.form.namedResponse', { name: schema.responseIdentity.name })}
    </p>}
    {status === 'sent' ? <>
      <div role="status" aria-atomic="true" className="qdb-form-confirmation">
        <h2>{submitScreen?.confirmationTitle || t('dbx.form.submitted')}</h2>
        {submitScreen?.confirmationBody && <p>{submitScreen.confirmationBody}</p>}
      </div>
      <div className="qdb-form-actions">
        {responsePageId && <Link className="modal-btn primary" to={`/${encodeURIComponent(responsePageId)}`}>{t('dbx.form.viewSubmission')}</Link>}
        <button type="button" className="modal-btn" onClick={() => {
          attemptId.current = undefined;
          setAnswers({});
          setFilesByProperty({});
          setResponsePageId(undefined);
          setStatus('writing');
        }}>{t('dbx.form.submitAnother')}</button>
      </div>
    </> : <form onSubmit={(event) => void send(event)}>
      <fieldset className="qdb-form-fields" disabled={status === 'sending'}>
        {questions.map((question) => <QuestionInput key={question.propertyId} question={question} searchPeople={searchPeople}
          searchRelatedPages={searchRelatedPages} publicToken={publicToken}
          files={filesByProperty[question.propertyId]} onFilesChange={(files) => {
            attemptId.current = undefined;
            setError('');
            setFilesByProperty((previous) => ({ ...previous, [question.propertyId]: files }));
          }}
          value={answers[question.propertyId]} onChange={(value) => {
            attemptId.current = undefined;
            setError('');
            setAnswers((previous) => ({ ...previous, [question.propertyId]: value }));
          }} />)}
      </fieldset>
      {!schema.questions.length && <p>{t('dbx.form.empty')}</p>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="modal-btn primary qdb-form-submit" data-color={submitScreen?.buttonColor}
        disabled={!onSubmit || !schema.questions.length || status === 'sending'}>
        {submitScreen?.buttonText || t('dbx.form.submit')}
      </button>
    </form>}
  </section>;
}

type FormSharingSettings = Parameters<typeof setDatabaseFormSharing>[2];

function FormSharingDialog({ databaseId, viewId, inFlight, onClose, onChange }: {
  databaseId: string; viewId: string; onClose: () => void; onChange?: (sharing: DbFormSharing) => void;
  inFlight: RefObject<Promise<DbFormSharing> | undefined>;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const audienceId = useId();
  const accessId = useId();
  const [sharing, setSharing] = useState<DbFormSharing>();
  const [pending, setPending] = useState<FormSharingSettings>();
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [confirmPublic, setConfirmPublic] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    if (!dialog.current?.open) dialog.current?.showModal();
    async function load() {
      await inFlight.current?.catch(() => undefined);
      if (controller.signal.aborted) return;
      const settings = await getDatabaseFormSharing(databaseId, viewId, controller.signal);
      if (!controller.signal.aborted) setSharing(settings);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setError(t('dbx.form.unavailable'));
    });
    return () => controller.abort();
  }, [databaseId, viewId, inFlight, t]);

  const busy = !!pending;
  const audience = pending?.audience ?? sharing?.audience;
  const workspaceAnonymous = pending?.workspaceAnonymous ?? !!sharing?.workspaceAnonymous;
  const submissionAccess = pending?.submissionAccess ?? sharing?.submissionAccess ?? 'none';
  const href = sharing?.audience === 'public' ? (sharing.publicToken && publicDatabaseFormResponsePath(sharing.publicToken))
    : sharing && databaseFormResponsePath(databaseId, viewId);

  async function save(settings: FormSharingSettings) {
    if (!sharing?.canChange || inFlight.current) return;
    setPending(settings);
    setError('');
    setCopied(false);
    try {
      inFlight.current = setDatabaseFormSharing(databaseId, viewId, settings);
      const saved = await inFlight.current;
      setSharing(saved);
      onChange?.(saved);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally {
      inFlight.current = undefined;
      setPending(undefined);
    }
  }

  return <dialog className="qdb-form-sharing" ref={dialog} aria-labelledby={heading} aria-busy={busy} onClose={onClose}>
    <h2 id={heading}>{t('dbx.form.share')}</h2>
    {sharing ? <div className="qdb-form-question">
      <label htmlFor={audienceId}>{t('dbx.form.audience')}</label>
      <select id={audienceId} disabled={!sharing.canChange || busy || confirmPublic} value={audience} onChange={(event) => {
        const next = audiences.find((option) => option === event.target.value);
        if (!next || next === audience) return;
        if (next === 'public' && sharing.audience !== 'public' && sharing.publicExcludedQuestions?.length) {
          setConfirmPublic(true);
          return;
        }
        void save({ audience: next });
      }}>
        {audiences.map((option) => <option key={option} value={option}>{t(`dbx.form.audience.${option}`)}</option>)}
      </select>
    </div> : !error && <p role="status">{t('common.loading')}</p>}
    {confirmPublic && <div className="qdb-form-sharing-warning" role="alert">
      <p>{t('dbx.form.publicExcluded')}</p>
      <ul>{sharing?.publicExcludedQuestions?.map((name, index) => <li key={index}>{name}</li>)}</ul>
      <div className="qdb-form-actions">
        <button type="button" className="modal-btn" onClick={() => setConfirmPublic(false)}>{t('dbx.cancel')}</button>
        <button type="button" className="modal-btn primary" onClick={() => {
          setConfirmPublic(false);
          void save({ audience: 'public' });
        }}>{t('dbx.form.confirmPublic')}</button>
      </div>
    </div>}
    {audience === 'workspace' && <label className="qdb-form-check qdb-form-sharing-anonymity">
      <input type="checkbox" role="switch" checked={workspaceAnonymous} disabled={!sharing?.canChange || busy || confirmPublic}
        onChange={(event) => void save({ audience: 'workspace', workspaceAnonymous: event.currentTarget.checked })} />
      {t('dbx.form.anonymousResponses')}
    </label>}
    {audience === 'workspace' && <div className="qdb-form-question qdb-form-sharing-submission">
      <label htmlFor={accessId}>{t('dbx.form.submissionAccess')}</label>
      <select id={accessId} value={workspaceAnonymous ? 'none' : submissionAccess}
        disabled={!sharing?.canChange || busy || confirmPublic || workspaceAnonymous} onChange={(event) => {
          const next = DATABASE_FORM_SUBMISSION_ACCESS.find((permission) => permission === event.currentTarget.value);
          if (next && next !== submissionAccess) void save({ audience: 'workspace', submissionAccess: next });
        }}>
        {DATABASE_FORM_SUBMISSION_ACCESS.map((permission) => <option key={permission} value={permission}>
          {t(`dbx.form.submissionAccess.${permission}`)}
        </option>)}
      </select>
    </div>}
    {audience === 'public' && <p className="qdb-form-hint">{t('dbx.form.anonymous')}</p>}
    {href && <div className="qdb-form-actions">
      {audience !== 'closed' && !busy && <a className="modal-btn" href={href} target="_blank" rel="noopener noreferrer">
        <ExternalLink size={14} />{t('dbx.form.open')}
      </a>}
      <button type="button" className="modal-btn" disabled={busy} onClick={() => {
        void navigator.clipboard.writeText(new URL(href, location.origin).href)
          .then(() => setCopied(true)).catch(() => setError(t('dbx.saveFailed')));
      }}><Link2 size={14} />{t('dbx.form.copyLink')}</button>
    </div>}
    {copied && <p role="status">{t('dbx.form.copied')}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="qdb-form-actions qdb-form-sharing-footer">
      <button type="button" className="modal-btn" onClick={() => dialog.current?.close()}>{t('dbx.close')}</button>
    </div>
  </dialog>;
}

function FormSharing({ databaseId, viewId, onChange }: {
  databaseId: string; viewId: string; onChange?: (sharing: DbFormSharing) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const inFlight = useRef<Promise<DbFormSharing>>(undefined);
  return <>
    <button type="button" className="modal-btn" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t('dbx.form.share')}</button>
    {open && <FormSharingDialog databaseId={databaseId} viewId={viewId} inFlight={inFlight} onChange={onChange}
      onClose={() => setOpen(false)} />}
  </>;
}

function FormChoiceEditor({ options, existingIds, onChange, onBranch }: {
  options: DbOption[];
  existingIds: ReadonlySet<string>;
  onChange: (options: DbOption[]) => void;
  onBranch: (optionId: string) => void;
}) {
  const { t } = useI18n();
  const focusOption = useRef<string>(undefined);
  return <div className="qdb-form-option-editor">
    {options.map((option, index) => <div className="qdb-form-option-edit" key={option.id}>
      <input aria-label={t('dbx.form.optionName', { count: index + 1 })} value={option.name} maxLength={200}
        ref={(input) => {
          if (!input || focusOption.current !== option.id) return;
          focusOption.current = undefined;
          input.focus();
        }} onChange={(event) => onChange(options.map((item) => item.id === option.id ? { ...item, name: event.target.value } : item))} />
      <button type="button" className="modal-btn" disabled={!option.name.trim()}
        title={t('dbx.form.addCondition', { option: option.name })} aria-label={t('dbx.form.addCondition', { option: option.name })}
        onClick={() => onBranch(option.id)}><GitBranch size={14} /></button>
      {!existingIds.has(option.id) && <button type="button" className="modal-btn"
        aria-label={t('dbx.form.removeOption', { count: index + 1 })}
        onClick={() => onChange(options.filter(({ id }) => id !== option.id))}><Trash2 size={14} /></button>}
    </div>)}
    <button type="button" className="modal-btn" disabled={options.length >= MAX_DATABASE_PROPERTY_OPTIONS}
      onClick={() => {
        const id = crypto.randomUUID();
        focusOption.current = id;
        onChange([...options, { id, name: '', color: 'default' }]);
      }}><Plus size={14} />{t('dbx.form.addOption')}</button>
  </div>;
}

function FormEmailPreference({ databaseId, viewId }: { databaseId: string; viewId: string }) {
  const { t } = useI18n();
  const [preference, setPreference] = useState<DbFormEmailPreference>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const noteId = useId();

  useEffect(() => {
    const controller = new AbortController();
    void getDatabaseFormEmailPreference(databaseId, viewId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setPreference(result);
    }, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [databaseId, viewId]);

  const update = async (enabled: boolean) => {
    setSaving(true);
    setFailed(false);
    try {
      setPreference(await setDatabaseFormEmailPreference(databaseId, viewId, enabled));
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  const reason = preference && (!preference.mailConfigured ? 'dbx.form.emailUnavailable'
    : !preference.emailVerified ? 'dbx.form.emailUnverified' : undefined);
  return <div>
    <label className="qdb-form-check">
      <input type="checkbox" checked={preference?.enabled ?? false}
        disabled={!preference || saving || (!!reason && !preference.enabled)}
        aria-describedby={reason ? noteId : undefined} onChange={(event) => void update(event.currentTarget.checked)} />
      {t('dbx.form.emailCopy')}
    </label>
    {reason && <p id={noteId} className="qdb-form-hint">{t(reason)}</p>}
    {failed && <p role="alert">{t('dbx.form.emailPreferenceFailed')}</p>}
  </div>;
}

function FormEditor({ databaseId, data, view, onSave, onRename, onDelete, respondentName, initialSettingsOpen }: {
  databaseId: string;
  data: DbData;
  view: DbView;
  onSave: SaveForm;
  onRename: (name: string) => Promise<unknown>;
  onDelete?: () => Promise<void>;
  respondentName?: string;
  initialSettingsOpen?: boolean;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<DbFormView>();
  const [newProperties, setNewProperties] = useState<DbFormNewProperty[]>([]);
  const [edits, setEdits] = useState<Record<string, DbFormPropertyEdit>>({});
  const [newQuestion, setNewQuestion] = useState<{ name: string; type: DbFormPropertyType; showWhen?: DbFormQuestionCondition }>();
  const [editingBranch, setEditingBranch] = useState<DbFormQuestionCondition>();
  const [preview, setPreview] = useState(false);
  const [previewSharing, setPreviewSharing] = useState<DbFormSharing>();
  const [busy, setBusy] = useState(false);
  const [uploadingAppearance, setUploadingAppearance] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const form = draft ?? view.form ?? { questions: [] };
  const stagedIds = new Set(newProperties.map(({ id }) => id));
  const properties = [...data.schema.properties.filter(({ id }) => !stagedIds.has(id)).map((property) => {
    const edit = edits[property.id];
    const type = edit?.typeAfter ?? property.type;
    return { ...property, type, name: edit?.name?.after ?? property.name,
      options: edit?.typeAfter && !isDatabaseFormChoice(type) ? undefined : edit?.options?.after ?? property.options };
  }), ...newProperties];
  const schema = databaseFormResponseSchema({ ...view, form }, properties, data.title);
  const eligible = properties.filter(({ type }) => supportsDatabaseFormQuestion(type));
  const available = eligible.filter(({ id }) => !form.questions.some(({ propertyId }) => propertyId === id));
  const questionsById = new Map(form.questions.map((question) => [question.propertyId, question]));

  const searchPreviewPeople = useCallback((query: string, signal: AbortSignal) =>
    searchDatabaseFormPeople(databaseId, view.id, query, signal, true), [databaseId, view.id]);
  const publicPreview = previewSharing?.audience === 'public';
  const searchPreviewRelations = useCallback((propertyId: string, query: string, signal: AbortSignal) =>
    searchDatabaseFormRelations({ databaseId, viewId: view.id, preview: true, publicPreview }, propertyId, query, signal),
  [databaseId, view.id, publicPreview]);
  useEffect(() => {
    const controller = new AbortController();
    void getDatabaseFormSharing(databaseId, view.id, controller.signal).then((sharing) => {
      if (!controller.signal.aborted) setPreviewSharing(sharing);
    }, () => {
      if (!controller.signal.aborted) setPreviewSharing(undefined);
    });
    return () => controller.abort();
  }, [databaseId, view.id, preview]);

  let previewIdentity: DbFormResponseSchema['responseIdentity'];
  if (previewSharing?.audience === 'public' || (previewSharing?.audience === 'workspace' && previewSharing.workspaceAnonymous))
    previewIdentity = { kind: 'anonymous' };
  else if (previewSharing?.audience === 'workspace' && respondentName) previewIdentity = { kind: 'named', name: respondentName };

  const change = (patch: Partial<DbFormView>) => {
    setNotice('');
    setError('');
    setDraft((current) => ({ ...(current ?? view.form ?? { questions: [] }), ...patch, ...(patch.questions && {
      questions: orderDatabaseFormQuestions(patch.questions, (id) => properties.find((property) => property.id === id)?.options),
    }) }));
  };
  const updateQuestion = (propertyId: string, patch: Partial<DbFormQuestion>) =>
    change({ questions: form.questions.map((question) => question.propertyId === propertyId ? { ...question, ...patch } : question) });
  const updateSubmitScreen = (patch: DbFormSubmitScreen) =>
    change({ submitScreen: { ...form.submitScreen, ...patch } });
  const editProperty = (id: string, patch: { name?: string; options?: DbOption[] }) => {
    setNotice('');
    setError('');
    if (stagedIds.has(id)) {
      setNewProperties((current) => current.map((property) => property.id === id ? { ...property, ...patch } : property));
      return;
    }
    const property = data.schema.properties.find((item) => item.id === id);
    if (!property) return;
    setEdits((current) => {
      const prior = current[id];
      const next: DbFormPropertyEdit = prior ? { ...prior } : { id, type: property.type };
      if (patch.name !== undefined) next.name = { before: prior?.name?.before ?? property.name, after: patch.name };
      if (patch.options !== undefined) next.options = { before: prior?.options?.before ?? property.options ?? [], after: patch.options };
      return { ...current, [id]: next };
    });
  };
  const moveQuestion = (from: number, to: number) => {
    const questions = [...form.questions];
    [questions[from], questions[to]] = [questions[to]!, questions[from]!];
    change({ questions });
  };
  function changeQuestionType(propertyId: string, type: DbFormPropertyType) {
    const original = data.schema.properties.find(({ id }) => id === propertyId);
    const choice = isDatabaseFormChoice(type);
    if (stagedIds.has(propertyId)) {
      setNewProperties((current) => current.map((property) => property.id === propertyId
        ? { ...property, type, options: choice ? property.options ?? [] : undefined } : property));
    } else if (original) {
      setEdits((current) => ({ ...current, [propertyId]: {
        ...current[propertyId], id: propertyId, type: original.type,
        typeAfter: original.type === type ? undefined : type,
        options: choice ? current[propertyId]?.options : undefined,
      } }));
    }
    if (!choice && editingBranch?.propertyId === propertyId) setEditingBranch(undefined);
    if (!choice && newQuestion?.showWhen?.propertyId === propertyId) setNewQuestion(undefined);
    change({ questions: form.questions.map((question) => {
      if (question.propertyId === propertyId) return { ...question, longAnswer: undefined, choiceDisplay: undefined,
        maxChoices: undefined, ...newDatabaseFormQuestion(propertyId, type) };
      return !choice && question.showWhen?.propertyId === propertyId ? { ...question, showWhen: undefined } : question;
    }) });
  }
  function removeQuestions(propertyIds: string[]) {
    const removed = new Set(propertyIds);
    for (const { propertyId, showWhen } of form.questions) {
      if (showWhen && removed.has(showWhen.propertyId)) removed.add(propertyId);
    }
    setNewProperties((current) => current.filter(({ id }) => !removed.has(id)));
    setEdits((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))));
    if (newQuestion?.showWhen && removed.has(newQuestion.showWhen.propertyId)) setNewQuestion(undefined);
    change({ questions: form.questions.filter(({ propertyId }) => !removed.has(propertyId)) });
  }

  function editChoices(propertyId: string, options: DbOption[]) {
    editProperty(propertyId, { options });
    const optionIds = new Set(options.map(({ id }) => id));
    const removed = form.questions.filter(({ showWhen }) => showWhen?.propertyId === propertyId && !optionIds.has(showWhen.optionId));
    if (removed.length) removeQuestions(removed.map((question) => question.propertyId));
    if (newQuestion?.showWhen?.propertyId === propertyId && !optionIds.has(newQuestion.showWhen.optionId)) setNewQuestion(undefined);
    if (editingBranch?.propertyId === propertyId && !optionIds.has(editingBranch.optionId)) setEditingBranch(undefined);
  }
  function duplicateQuestion(index: number) {
    const question = form.questions[index];
    const property = properties.find(({ id }) => id === question.propertyId);
    if (!property || property.type === 'title' || !supportsDatabaseFormQuestion(property.type)) return;
    const usedNames = new Set(properties.map(({ name }) => name.trim()));
    let name = duplicatePropertyName(property.name.trim());
    while (usedNames.has(name)) name = duplicatePropertyName(name);
    const copy: DbFormNewProperty = {
      id: crypto.randomUUID(), name, type: property.type,
      ...(property.options && { options: property.options.map((option) => ({ ...option, id: crypto.randomUUID() })) }),
    };
    const questions = [...form.questions];
    questions.splice(index + 1, 0, {
      ...question, propertyId: copy.id, label: question.label || property.name, syncPropertyName: false,
      ...(property.type === 'text' && { longAnswer: question.longAnswer !== false }),
    });
    setNewProperties([...newProperties, copy]);
    change({ questions });
  }
  function addQuestionProperty() {
    if (!newQuestion?.name.trim()) return;
    const choice = isDatabaseFormChoice(newQuestion.type);
    const property: DbFormNewProperty = { type: newQuestion.type, name: newQuestion.name.trim(), id: crypto.randomUUID(),
      ...(choice && { options: [] }) };
    setNewProperties([...newProperties, property]);
    change({ questions: [...form.questions, { ...newDatabaseFormQuestion(property.id, property.type),
      ...(newQuestion.showWhen && { showWhen: newQuestion.showWhen }) }] });
    setNewQuestion(undefined);
  }
  function addExistingQuestion(id: string) {
    const property = available.find((entry) => entry.id === id);
    if (property) change({ questions: [...form.questions, newDatabaseFormQuestion(property.id, property.type)] });
  }
  async function save() {
    const changes = Object.values(edits);
    if (newProperties.some(({ name }) => !name.trim()) || changes.some(({ name }) => name && !name.after.trim())) {
      setError(t('dbx.form.emptyPropertyName'));
      return;
    }
    const invalidOptions = (options: DbOption[] | undefined) => {
      if (!options) return false;
      const names = options.map(({ name }) => name.trim());
      return names.some((name) => !name) || new Set(names).size !== names.length;
    };
    if (newProperties.some(({ options }) => invalidOptions(options)) || changes.some(({ options }) => invalidOptions(options?.after))) {
      setError(t('dbx.form.invalidOptions'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSave(form, newProperties, changes);
      setDraft(undefined);
      setNewProperties([]);
      setEdits({});
      setNotice(t('dbx.form.saved'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally {
      setBusy(false);
    }
  }
  function renderQuestionList(siblings: DbFormQuestion[]): ReactNode {
    return <ol className="qdb-form-question-list">
      {siblings.map((question, index) => {
        const { propertyId, label, description, required, longAnswer, choiceDisplay, maxChoices, syncPropertyName, showWhen } = question;
        const property = eligible.find(({ id }) => id === propertyId);
        if (!property) return null;
        const position = form.questions.indexOf(question);
        const nameSynced = syncPropertyName !== false && label === undefined;
        const existingOptions = edits[propertyId]?.options?.before ?? data.schema.properties.find(({ id }) => id === propertyId)?.options ?? [];
        return <li className="qdb-form-question-item" key={propertyId}>
          <div className="qdb-form-question-card">
            <div className="qdb-form-card-title">
              <span>{property.name}</span>
              <div className="qdb-form-actions">
                <button className="modal-btn" type="button" title={t('dbx.form.moveUp')} aria-label={t('dbx.form.moveUp')}
                  disabled={index === 0} onClick={() => moveQuestion(position, form.questions.indexOf(siblings[index - 1]))}><ArrowUp size={15} /></button>
                <button className="modal-btn" type="button" title={t('dbx.form.moveDown')} aria-label={t('dbx.form.moveDown')}
                  disabled={index === siblings.length - 1} onClick={() => moveQuestion(position, form.questions.indexOf(siblings[index + 1]))}><ArrowDown size={15} /></button>
                <button className="modal-btn" type="button" title={t('dbx.form.removeQuestion')} aria-label={t('dbx.form.removeQuestion')}
                  onClick={() => removeQuestions([propertyId])}>
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
            <label className="qdb-form-question">{t('dbx.form.questionLabel')}
              <input value={nameSynced ? property.name : label ?? ''} placeholder={property.name}
                maxLength={nameSynced ? MAX_DATABASE_PROPERTY_NAME_LENGTH : 500} onChange={(event) => {
                  const name = event.target.value;
                  if (nameSynced) editProperty(propertyId, { name });
                  else updateQuestion(propertyId, { label: name, syncPropertyName: false });
                }} />
            </label>
            <label className="qdb-form-check"><input type="checkbox" checked={!!required}
              onChange={(event) => updateQuestion(propertyId, { required: event.target.checked || undefined })} />{t('dbx.form.required')}</label>
            {property.type === 'person' && publicPreview &&
              <p className="qdb-form-hint">{t('dbx.form.publicPersonHidden')}</p>}
            {property.type === 'relation' && publicPreview && !previewSharing?.publicRelationQuestions?.includes(propertyId) &&
              <p className="qdb-form-hint">{t('dbx.form.publicRelationHidden')}</p>}
            {isDatabaseFormChoice(property.type) && <FormChoiceEditor options={property.options ?? []}
              existingIds={new Set(existingOptions.map(({ id }) => id))} onChange={(options) => editChoices(propertyId, options)}
              onBranch={(optionId) => setEditingBranch({ propertyId, optionId })} />}
            <details className="qdb-form-question-settings">
              <summary>{t('dbx.form.questionSettings')}</summary>
              <div>
                {property.type !== 'title' && <label className="qdb-form-question">{t('dbx.form.questionType')}
                  <select value={property.type === 'select' ? 'multi_select' : property.type} onChange={(event) => {
                    const type = newQuestionTypes.find((option) => option === event.currentTarget.value);
                    if (type && type !== property.type) changeQuestionType(propertyId, type);
                  }}>
                    {property.type === 'relation' && <option value="relation">{t('dbx.property.type.relation')}</option>}
                    {newQuestionTypes.map((type) => <option key={type} value={type}>
                      {t(type === 'multi_select' ? 'dbx.form.multipleChoice' : `dbx.property.type.${type}`)}
                    </option>)}
                  </select>
                </label>}
                <label className="qdb-form-check"><input type="checkbox" checked={nameSynced} onChange={(event) => {
                  updateQuestion(propertyId, event.target.checked ? { syncPropertyName: undefined, label: undefined }
                    : { syncPropertyName: false, label: property.name });
                }} />{t('dbx.form.syncPropertyName')}</label>
                <label className="qdb-form-question" htmlFor={`${view.id}-${propertyId}-description`}>{t('dbx.form.questionDescription')}</label>
                <textarea id={`${view.id}-${propertyId}-description`} value={description ?? ''} maxLength={4000}
                  onChange={(event) => updateQuestion(propertyId, { description: event.target.value })} />
                {property.type === 'text' && <label className="qdb-form-check">
                  <input type="checkbox" checked={longAnswer !== false}
                    onChange={(event) => updateQuestion(propertyId, { longAnswer: event.target.checked })} />
                  {t('dbx.form.longAnswer')}
                </label>}
                {isDatabaseFormChoice(property.type) && <div className="qdb-form-question">
                  <label htmlFor={`${view.id}-${propertyId}-display`}>{t('dbx.form.choiceDisplay')}</label>
                  <select id={`${view.id}-${propertyId}-display`} value={databaseFormChoiceDisplay(property.type, choiceDisplay)}
                    onChange={(event) => updateQuestion(propertyId, { choiceDisplay: event.target.value as DbFormChoiceDisplay })}>
                    <option value="list">{t('dbx.form.choiceList')}</option>
                    <option value="dropdown">{t('dbx.form.choiceDropdown')}</option>
                  </select>
                </div>}
                {(property.type === 'multi_select' || property.type === 'person' || property.type === 'relation') && <div className="qdb-form-question">
                  <label htmlFor={`${view.id}-${propertyId}-limit`}>{t('dbx.form.choiceLimit')}</label>
                  <input id={`${view.id}-${propertyId}-limit`} type="number" min={1} max={MAX_DATABASE_PROPERTY_OPTIONS}
                    value={maxChoices ?? ''} placeholder={t('dbx.form.unlimitedChoice')}
                    onChange={(event) => {
                      const input = event.currentTarget;
                      if (input.validity.valid) updateQuestion(propertyId, { maxChoices: input.value ? input.valueAsNumber : undefined });
                    }} />
                </div>}
                {(property.type !== 'title' || showWhen) && <div className="qdb-form-actions">
                  {property.type !== 'title' && property.type !== 'relation' &&
                    <button type="button" className="modal-btn" disabled={!property.name.trim()} onClick={() => duplicateQuestion(position)}>
                    <Copy size={14} aria-hidden="true" />{t('dbx.form.duplicateQuestion')}
                  </button>}
                  {showWhen && <button type="button" className="modal-btn" onClick={() => updateQuestion(propertyId, { showWhen: undefined })}>
                    {t('dbx.form.removeCondition')}
                  </button>}
                </div>}
              </div>
            </details>
          </div>
          {isDatabaseFormChoice(property.type) && renderFollowUps(propertyId, property.options ?? [])}
        </li>;
      })}
    </ol>;
  }
  function renderFollowUps(propertyId: string, options: DbOption[]) {
    const ancestors = new Set([propertyId]);
    let ancestor = questionsById.get(propertyId)?.showWhen;
    while (ancestor && !ancestors.has(ancestor.propertyId)) {
      ancestors.add(ancestor.propertyId);
      ancestor = questionsById.get(ancestor.propertyId)?.showWhen;
    }
    return options.map((option) => {
      const condition = { propertyId, optionId: option.id };
      const followUps = form.questions.filter(({ showWhen }) => sameCondition(showWhen, condition));
      if (!followUps.length && !sameCondition(editingBranch, condition)) return null;
      const choices = eligible.filter(({ id }) => !ancestors.has(id) && !sameCondition(questionsById.get(id)?.showWhen, condition));
      const label = t('dbx.form.conditionGroup', { option: option.name });
      return <div className="qdb-form-branch" role="group" aria-label={label} key={option.id}>
        <div className="qdb-form-branch-label"><GitBranch size={14} aria-hidden="true" />{label}</div>
        {!!followUps.length && renderQuestionList(followUps)}
        {!!choices.length && <label className="qdb-form-question">{t('dbx.form.selectFollowUp')}
          <select value="" onChange={(event) => {
            const id = event.currentTarget.value;
            const choice = choices.find((entry) => entry.id === id);
            if (!choice) return;
            if (questionsById.has(id)) updateQuestion(id, { showWhen: condition });
            else change({ questions: [...form.questions, { ...newDatabaseFormQuestion(id, choice.type), showWhen: condition }] });
          }}>
            <option value="">{t('dbx.form.choose')}</option>
            {choices.map(({ id, name }) => <option key={id} value={id}>{questionsById.get(id)?.label || name}</option>)}
          </select>
        </label>}
        {renderNewQuestion(condition)}
      </div>;
    });
  }
  function renderNewQuestion(condition?: DbFormQuestionCondition) {
    if (newQuestion && (condition ? sameCondition(newQuestion.showWhen, condition) : !newQuestion.showWhen)) return <div className="qdb-form-question-card">
        <label className="qdb-form-question">{t('dbx.form.newQuestionName')}
          <input autoFocus value={newQuestion.name} maxLength={MAX_DATABASE_PROPERTY_NAME_LENGTH}
            onChange={(event) => setNewQuestion({ ...newQuestion, name: event.target.value })} />
        </label>
        <label className="qdb-form-question">{t('dbx.form.newQuestionType')}
          <select value={newQuestion.type} onChange={(event) => {
            const type = newQuestionTypes.find((option) => option === event.target.value);
            if (type) setNewQuestion({ ...newQuestion, type });
          }}>
            {newQuestionTypes.map((type) => <option key={type} value={type}>
              {t(type === 'multi_select' ? 'dbx.form.multipleChoice' : `dbx.property.type.${type}`)}
            </option>)}
          </select>
        </label>
        <div className="qdb-form-actions">
          <button type="button" className="modal-btn" onClick={() => setNewQuestion(undefined)}>{t('dbx.cancel')}</button>
          <button type="button" className="modal-btn primary" disabled={!newQuestion.name.trim()} onClick={addQuestionProperty}>
            {t('dbx.form.createQuestion')}
          </button>
        </div>
      </div>;
    return <div className="qdb-form-actions">
      <button type="button" className="modal-btn" onClick={() => setNewQuestion({ name: '', type: 'text', showWhen: condition })}>
        <Plus size={14} />{t('dbx.form.createQuestion')}
      </button>
    </div>;
  }

  const submitSettings = <fieldset className="qdb-form-submit-settings" aria-label={t('dbx.form.submitScreen')} disabled={busy}>
    <div className="qdb-form-submit-settings-fields">
      <label className="qdb-form-question">{t('dbx.form.submitButtonText')}
        <input value={form.submitScreen?.buttonText ?? ''} placeholder={t('dbx.form.submit')} maxLength={200}
          onChange={(event) => updateSubmitScreen({ buttonText: event.target.value })} />
      </label>
      <label className="qdb-form-question">{t('dbx.form.submitButtonColor')}
        <select value={form.submitScreen?.buttonColor ?? 'default'} onChange={(event) => {
          const buttonColor = DATABASE_OPTION_COLORS.find((color) => color === event.target.value);
          updateSubmitScreen({ buttonColor });
        }}>
          {DATABASE_OPTION_COLORS.map((color) => <option key={color} value={color}>{t(`dbx.property.color.${color}`)}</option>)}
        </select>
      </label>
      <label className="qdb-form-question">{t('dbx.form.confirmationTitle')}
        <input value={form.submitScreen?.confirmationTitle ?? ''} placeholder={t('dbx.form.submitted')} maxLength={200}
          onChange={(event) => updateSubmitScreen({ confirmationTitle: event.target.value })} />
      </label>
      <label className="qdb-form-question">{t('dbx.form.confirmationBody')}
        <textarea value={form.submitScreen?.confirmationBody ?? ''} maxLength={4000}
          onChange={(event) => updateSubmitScreen({ confirmationBody: event.target.value })} />
      </label>
      <FormEmailPreference key={view.id} databaseId={databaseId} viewId={view.id} />
    </div>
  </fieldset>;

  return <section className="qdb-form-editor">
    <div className="qdb-form-actions">
      <DatabaseFormSettings name={view.name} initialOpen={initialSettingsOpen} hidden={preview} available={available}
        onRename={onRename} onAddExisting={addExistingQuestion} onDelete={onDelete}
        onCreateQuestion={(type) => setNewQuestion((current) => ({ name: current?.showWhen ? '' : current?.name ?? '', type }))}>
        {submitSettings}
      </DatabaseFormSettings>
      <button className="modal-btn" type="button" aria-pressed={preview} disabled={uploadingAppearance} onClick={() => setPreview(!preview)}>
        {t(preview ? 'dbx.form.editor' : 'dbx.form.preview')}
      </button>
      <FormSharing databaseId={databaseId} viewId={view.id} onChange={setPreviewSharing} />
      <button type="button" className="modal-btn primary" disabled={busy || uploadingAppearance || (!draft && !Object.keys(edits).length)} onClick={() => void save()}>
        {t('dbx.form.save')}
      </button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {preview ? <ResponseForm schema={{ ...schema, responseIdentity: previewIdentity,
      questions: publicPreview ? schema.questions.filter(({ type, propertyId }) =>
        supportsPublicFormQuestion(type, previewSharing?.publicRelationQuestions?.includes(propertyId))) : schema.questions,
    }} searchPeople={searchPreviewPeople} searchRelatedPages={searchPreviewRelations} /> : <fieldset className="qdb-form-fields" disabled={busy}>
      <DatabaseFormAppearance icon={form.icon} cover={form.cover} onChange={change} onUploadState={setUploadingAppearance} />
      <label className="qdb-form-question">{t('dbx.form.title')}
        <input value={form.title ?? ''} placeholder={data.title} maxLength={200} onChange={(event) => change({ title: event.target.value })} />
      </label>
      <label className="qdb-form-question">{t('dbx.form.description')}
        <textarea value={form.description ?? ''} maxLength={4000} onChange={(event) => change({ description: event.target.value })} />
      </label>
      {renderQuestionList(form.questions.filter(({ showWhen }) => !showWhen))}
      {!!available.length && <label className="qdb-form-question">
        <span><Plus size={14} /> {t('dbx.form.addQuestion')}</span>
        <select value="" onChange={(event) => addExistingQuestion(event.target.value)}>
          <option value="">{t('dbx.form.choose')}</option>
          {available.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>}
      {renderNewQuestion()}
    </fieldset>}
  </section>;
}

export function DatabaseFormView({ databaseId, data, view, onSave, onRename, onDelete, respondentName, initialSettingsOpen }: {
  databaseId: string; data: DbData; view: DbView; onSave?: SaveForm; respondentName?: string;
  onRename?: (name: string) => Promise<unknown>;
  onDelete?: () => Promise<void>;
  initialSettingsOpen?: boolean;
}) {
  if (onSave && onRename) return <FormEditor databaseId={databaseId} data={data} view={view} onSave={onSave} onRename={onRename} onDelete={onDelete}
    respondentName={respondentName} initialSettingsOpen={initialSettingsOpen} />;
  return <div className="qdb-form-editor">
    <FormSharing databaseId={databaseId} viewId={view.id} />
  </div>;
}

export function DatabaseFormPage() {
  const { databaseId = '', viewId = '', publicToken } = useParams();
  const { t } = useI18n();
  const [result, setResult] = useState<{ key: string; schema?: DbFormResponseSchema }>();
  const key = publicToken ?? `${databaseId}:${viewId}`;
  const searchPeople = useCallback((query: string, signal: AbortSignal) =>
    searchDatabaseFormPeople(databaseId, viewId, query, signal), [databaseId, viewId]);
  const searchRelatedPages = useCallback((propertyId: string, query: string, signal: AbortSignal) =>
    searchDatabaseFormRelations(publicToken ? { publicToken } : { databaseId, viewId }, propertyId, query, signal),
  [databaseId, viewId, publicToken]);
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
  async function submit(id: string, answers: Record<string, DbValue>) {
    if (publicToken) return submitPublicDatabaseForm(publicToken, id, answers);
    const identity = result?.schema?.responseIdentity;
    try {
      return await submitDatabaseForm(databaseId, viewId, id, answers, identity && identity.kind === 'anonymous');
    } catch (error) {
      if (error instanceof ApiError && (error.details as { code?: string } | undefined)?.code === 'form_identity_changed') {
        const schema = await getDatabaseForm(databaseId, viewId);
        setResult((current) => current?.key === key ? { key, schema } : current);
        throw new Error(t('dbx.form.identityChanged'));
      }
      throw error;
    }
  }
  return <main className="qdb-form-page">
    {result?.key !== key ? <p role="status">{t('common.loading')}</p>
      : result.schema ? <ResponseForm key={key} schema={result.schema} onSubmit={submit} searchPeople={publicToken ? undefined : searchPeople}
        searchRelatedPages={searchRelatedPages} publicToken={publicToken}
        onUpload={(id, propertyId, file) =>
        uploadDatabaseFormFile(publicToken ? { publicToken } : { databaseId, viewId }, id, propertyId, file)} />
      : <p role="alert">{t('dbx.form.unavailable')}</p>}
  </main>;
}
