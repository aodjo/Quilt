import { useState } from 'react';
import type { DbFormResponseQuestion, DbFormSubmissionPage, DbValue } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { updateDatabaseFormSubmission } from '../../lib/api';
import { FormFileLinks, QuestionInput } from './DatabaseForm';

interface AnswerEdit {
  before: DbValue;
  after: DbValue;
}

function answerText(question: DbFormResponseQuestion, value: DbValue) {
  const optionNames = new Map(question.options?.map(({ id, name }) => [id, name]));
  if (value == null) return '';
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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const canEdit = submission.canEdit && !readOnly;
  if (!submission.questions.length) return null;

  async function save() {
    setSaving(true);
    setError('');
    try {
      onSaved(await updateDatabaseFormSubmission(pageId, edits));
      setEdits({});
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('dbx.saveFailed'));
    } finally { setSaving(false); }
  }

  return <section className="qdb-form-submission" aria-label={t('dbx.form.submissionAnswers')}>
    {canEdit ? <>
      <fieldset className="qdb-form-fields" disabled={saving}>
        {submission.questions.map((question) => <QuestionInput key={question.propertyId} question={question}
          value={edits[question.propertyId] ? edits[question.propertyId].after : submission.cells[question.propertyId]}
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
      {!!Object.keys(edits).length && <div className="qdb-form-actions">
        <button className="modal-btn" type="button" disabled={saving} onClick={() => { setEdits({}); setError(''); }}>{t('dbx.cancel')}</button>
        <button className="modal-btn primary" type="button" disabled={saving} onClick={() => void save()}>{t('dbx.save')}</button>
      </div>}
    </> : <dl>
      {submission.questions.map((question) => {
        const value = submission.cells[question.propertyId];
        return <div key={question.propertyId}>
          <dt>{question.label}</dt>
          <dd>{question.type === 'file' ? <FormFileLinks value={value} />
            : typeof value === 'boolean' ? t(value ? 'dbx.form.yes' : 'dbx.form.no') : answerText(question, value) || '—'}</dd>
        </div>;
      })}
    </dl>}
  </section>;
}
