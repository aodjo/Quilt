import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { WorkspaceAdminDialog } from './WorkspaceAdminDialog';

const daysPerYear = 365;
const maxYears = 10;
const maxDays = daysPerYear * maxYears;
const durationFields = ['trashDays', 'deletedDays'] as const;
type DurationField = typeof durationFields[number];
type Duration = { value: string; unit: 'days' | 'years' };
type RetentionDraft = Record<DurationField, Duration>;

function durationOf(days: number): Duration {
  return days >= daysPerYear && days % daysPerYear === 0
    ? { value: String(days / daysPerYear), unit: 'years' } : { value: String(days), unit: 'days' };
}

function draftOf(policy: api.WorkspaceRetentionPolicy): RetentionDraft {
  return { trashDays: durationOf(policy.trashDays), deletedDays: durationOf(policy.deletedDays) };
}

function durationDays({ value, unit }: Duration) {
  const days = Number(value) * (unit === 'years' ? daysPerYear : 1);
  return Number.isInteger(Number(value)) && Number.isInteger(days) && days >= 1 && days <= maxDays ? days : null;
}

function RetentionForm({ workspaceId, workspaceName, initial }: {
  workspaceId: string;
  workspaceName: string;
  initial: api.WorkspaceRetentionPolicy;
}) {
  const { t } = useI18n();
  const fieldId = useId();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(() => draftOf(initial));
  const [confirmation, setConfirmation] = useState<api.WorkspaceRetentionPolicy>();
  const [confirmationName, setConfirmationName] = useState('');
  const [pending, setPending] = useState(false);
  const [updated, setUpdated] = useState(false);
  const [error, setError] = useState('');
  const saveRequest = useRef<AbortController>(null);
  useEffect(() => () => saveRequest.current?.abort(), []);

  const trashDays = durationDays(draft.trashDays);
  const deletedDays = durationDays(draft.deletedDays);
  const valid = trashDays !== null && deletedDays !== null;
  const dirty = trashDays !== saved.trashDays || deletedDays !== saved.deletedDays;
  const update = (field: DurationField, patch: Partial<Duration>) => {
    setDraft((current) => ({ ...current, [field]: { ...current[field], ...patch } }));
    setUpdated(false);
    setError('');
  };

  const save = async (next: api.WorkspaceRetentionPolicy, name?: string) => {
    if (saveRequest.current) return;
    const controller = new AbortController();
    saveRequest.current = controller;
    setPending(true);
    setError('');
    try {
      const policy = await api.updateWorkspaceRetention(workspaceId, { ...next, confirmationName: name }, controller.signal);
      if (controller.signal.aborted) return;
      setSaved(policy);
      setConfirmation(undefined);
      setConfirmationName('');
      setUpdated(true);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('workspace.retention.saveFailed'));
    } finally {
      saveRequest.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (trashDays === null || deletedDays === null || !dirty || pending) return;
    const next = { trashDays, deletedDays };
    if (trashDays < saved.trashDays || deletedDays < saved.deletedDays) {
      setError('');
      setConfirmationName('');
      setConfirmation(next);
    } else void save(next);
  };

  const closeConfirmation = () => {
    setConfirmation(undefined);
    setConfirmationName('');
    setError('');
  };
  const confirmedName = workspaceName !== '' && confirmationName === workspaceName;

  return <>
    <form className="workspace-retention-form" onSubmit={submit}>
      {durationFields.map((field) => {
        const invalid = durationDays(draft[field]) === null;
        const fieldLabel = t(`workspace.retention.${field}`);
        const descriptionId = `${fieldId}-${field}-description`;
        const validationId = `${fieldId}-${field}-validation`;
        return <div key={field} className="workspace-retention-setting">
          <div>
            <label htmlFor={`${fieldId}-${field}`}>{fieldLabel}</label>
            <p id={descriptionId}>{t(`workspace.retention.${field}Description`)}</p>
          </div>
          <div className="workspace-retention-inputs">
            <input id={`${fieldId}-${field}`} className="settings-input" type="number" min={1} step={1}
              max={draft[field].unit === 'years' ? maxYears : maxDays} required data-workspace-retention-days={field}
              value={draft[field].value} disabled={pending} aria-invalid={invalid || undefined}
              aria-describedby={invalid ? `${descriptionId} ${validationId}` : descriptionId}
              onChange={(event) => update(field, { value: event.target.value })} />
            <select className="settings-input" data-workspace-retention-unit={field}
              aria-label={t('workspace.retention.unitFor', { name: fieldLabel })} value={draft[field].unit} disabled={pending}
              onChange={(event) => update(field, { unit: event.target.value === 'years' ? 'years' : 'days' })}>
              <option value="days">{t('workspace.retention.days')}</option>
              <option value="years">{t('workspace.retention.years')}</option>
            </select>
            {invalid && <p id={validationId} className="workspace-retention-validation">{t('workspace.retention.range')}</p>}
          </div>
        </div>;
      })}
      {error && !confirmation && <p className="settings-message error" role="alert">{error}</p>}
      {updated && <p className="settings-message success" role="status">{t('workspace.retention.saved')}</p>}
      <button type="submit" className="settings-save-btn" data-workspace-retention-save="" disabled={!valid || !dirty || pending}>
        {t(pending ? 'settings.saving' : 'workspace.retention.save')}
      </button>
    </form>
    {confirmation && <WorkspaceAdminDialog kind="retention" title={t('workspace.retention.shortenTitle')} busy={pending}
      onClose={closeConfirmation} actions={<>
        <button type="button" disabled={pending} onClick={closeConfirmation}>
          {t('common.cancel')}
        </button>
        <button type="button" className="workspace-admin-primary" data-workspace-retention-apply="" disabled={pending || !confirmedName}
          onClick={() => { if (confirmedName) void save(confirmation, confirmationName); }}>
          {t(pending ? 'settings.saving' : 'workspace.retention.save')}
        </button>
      </>}>
      {confirmation.trashDays < saved.trashDays && <p>{t('workspace.retention.shortenTrash')}</p>}
      {confirmation.deletedDays < saved.deletedDays && <p>{t('workspace.retention.shortenDeleted')}</p>}
      <label className="settings-label" htmlFor={`${fieldId}-confirmation`}>{t('workspace.retention.confirmationName', { name: workspaceName })}</label>
      <input id={`${fieldId}-confirmation`} className="settings-input" type="text" autoFocus autoComplete="off"
        data-workspace-retention-confirmation-name="" disabled={pending} value={confirmationName}
        onChange={(event) => setConfirmationName(event.target.value)} />
      {error && <p className="database-page-action-error" role="alert">{error}</p>}
    </WorkspaceAdminDialog>}
  </>;
}

export function WorkspaceRetention({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const { t } = useI18n();
  const headingId = useId();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ attempt: number; policy: api.WorkspaceRetentionPolicy } | { attempt: number; error: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void api.fetchWorkspaceRetention(workspaceId, controller.signal).then(
      (policy) => { if (!controller.signal.aborted) setResult({ attempt, policy }); },
      (error: unknown) => {
        if (!controller.signal.aborted) setResult({ attempt, error: error instanceof Error ? error.message : '' });
      },
    );
    return () => controller.abort();
  }, [attempt, workspaceId]);

  return <section className="workspace-admin-panel" aria-labelledby={headingId}>
    <h2 id={headingId}>{t('workspace.retention.title')}</h2>
    {result?.attempt !== attempt ? <p className="workspace-admin-feedback" role="status">{t('common.loading')}</p>
      : 'error' in result ? <div className="workspace-admin-feedback" role="alert">
        <span>{result.error || t('workspace.retention.loadFailed')}</span>
        <button type="button" className="modal-btn" onClick={() => setAttempt((version) => version + 1)}>{t('trash.retry')}</button>
      </div> : <RetentionForm initial={result.policy} workspaceId={workspaceId} workspaceName={workspaceName} />}
  </section>;
}
