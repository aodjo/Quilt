import { useCallback, useRef, useState } from 'react';
import type { DbFormPerson, DbFormResponseQuestion, DbFormSubmissionPage, DbValue } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { ApiError, searchDatabaseFormSubmissionPeople, updateDatabaseFormSubmission, uploadDatabaseFormSubmissionFile } from '../../lib/api';
import { formFileUrls, stageSelectedFormFiles, type FormFileUploadCache } from '../../lib/databaseFormFiles';
import { FormFileLinks, QuestionInput } from './DatabaseForm';

interface AnswerEdit {
  before: DbValue;
  after: DbValue;
}

function answerText(question: DbFormResponseQuestion, value: DbValue, people: DbFormPerson[] | undefined, unknownPerson: string) {
  if (value == null) return '';
  if (question.type === 'person') {
    const names = new Map(people?.map(({ id, name }) => [id, name]));
    return Array.isArray(value) ? value.map((id) => names.get(String(id)) ?? unknownPerson).join(', ') : '';
  }
  const optionNames = new Map(question.options?.map(({ id, name }) => [id, name]));
  if (Array.isArray(value)) return value.map((entry) => optionNames.get(String(entry)) ?? String(entry ?? '')).join(', ');
  return optionNames.get(String(value)) ?? String(value);
}

export function DatabaseFormSubmissionProperties({ pageId, submission, readOnly, onSaved }: {
  pageId: string;
  submission: DbFormSubmissionPage;
  readOnly: boolean;
  onSaved: (submission: DbFormSubmissionPage) => void;
}) {
  const { t } = useI18n();
  const [edits, setEdits] = useState<Record<string, AnswerEdit>>({});
  const [filesByProperty, setFilesByProperty] = useState<Record<string, File[]>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const uploaded = useRef<FormFileUploadCache>(new WeakMap());
  const searchPeople = useCallback((query: string, signal: AbortSignal) =>
    searchDatabaseFormSubmissionPeople(pageId, query, signal), [pageId]);
  const canEdit = submission.canEdit && !readOnly;
  const hasDraft = Object.keys(edits).length > 0 || Object.values(filesByProperty).some((files) => files.length);
  if (!submission.questions.length) return null;

  function clearDraft() {
    setEdits({});
    setFilesByProperty({});
    uploaded.current = new WeakMap();
    setError('');
  }

  async function save() {
    setSaving(true);
    setError('');
    try {
      const changes = { ...edits };
      for (const [propertyId, files] of Object.entries(filesByProperty)) {
        if (!files.length) continue;
        const change = changes[propertyId] ?? {
          before: submission.cells[propertyId] ?? null,
          after: submission.cells[propertyId] ?? null,
        };
        const urls = await stageSelectedFormFiles(files, uploaded.current, pageId, propertyId,
          (file) => uploadDatabaseFormSubmissionFile(pageId, propertyId, file));
        changes[propertyId] = { before: change.before, after: [...formFileUrls(change.after), ...urls] };
      }
      onSaved(await updateDatabaseFormSubmission(pageId, changes));
      clearDraft();
    } catch (failure) {
      if (failure instanceof ApiError && (failure.details as { code?: string } | undefined)?.code === 'form_attachment_unavailable') {
        uploaded.current = new WeakMap();
        setError(t('dbx.form.expiredEditedAttachment'));
      } else setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally { setSaving(false); }
  }

  return <section className="qdb-form-submission" aria-label={t('dbx.form.submissionAnswers')}>
    {canEdit ? <>
      <fieldset className="qdb-form-fields" disabled={saving}>
        {submission.questions.map((question) => <QuestionInput key={question.propertyId} question={question}
          value={edits[question.propertyId] ? edits[question.propertyId].after : submission.cells[question.propertyId]}
          people={submission.people} searchPeople={searchPeople}
          files={filesByProperty[question.propertyId]} onFilesChange={(files) => {
            setFilesByProperty((current) => ({ ...current, [question.propertyId]: files }));
            setError('');
          }}
          onChange={(after) => {
            setEdits((current) => {
              const id = question.propertyId;
              const before = current[id] ? current[id].before : submission.cells[id] ?? null;
              const next = { ...current };
              if (JSON.stringify(before) === JSON.stringify(after)) delete next[id];
              else next[id] = { before, after };
              return next;
            });
            setError('');
          }} />)}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {hasDraft && <div className="qdb-form-actions">
        <button className="modal-btn" type="button" disabled={saving} onClick={clearDraft}>{t('dbx.cancel')}</button>
        <button className="modal-btn primary" type="button" disabled={saving} onClick={() => void save()}>{t('dbx.save')}</button>
      </div>}
    </> : <dl>
      {submission.questions.map((question) => {
        const value = submission.cells[question.propertyId];
        return <div key={question.propertyId}>
          <dt>{question.label}</dt>
          <dd>{question.type === 'file' ? <FormFileLinks value={value} />
            : typeof value === 'boolean' ? t(value ? 'dbx.form.yes' : 'dbx.form.no')
            : answerText(question, value, submission.people, t('dbx.cell.unknownPerson')) || '—'}</dd>
        </div>;
      })}
    </dl>}
  </section>;
}
