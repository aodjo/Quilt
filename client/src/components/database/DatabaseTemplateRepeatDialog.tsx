import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Clock3, X } from 'lucide-react';
import {
  normalizeTemplateRepeatSettings,
  TEMPLATE_REPEAT_MAX_INTERVAL,
  type DbTemplateRepeat,
  type DbTemplateRepeatSettings,
} from '../../../../worker/src/lib/database-recurrence';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import './database-template-repeat-dialog.css';

interface Props {
  templateName: string;
  repeat: DbTemplateRepeat | null;
  theme?: 'light' | 'dark';
  onSave: (settings: DbTemplateRepeatSettings | null) => Promise<unknown>;
  onClose: () => void;
}

const frequencies = ['daily', 'weekly', 'monthly', 'yearly'] as const;
const weekdays = [0, 1, 2, 3, 4, 5, 6];

function initialSettings(): DbTemplateRepeatSettings {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return {
    frequency: 'daily',
    interval: 1,
    startDate: `${now.getFullYear()}-${month}-${day}`,
    time: '09:00',
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  };
}

export function DatabaseTemplateRepeatDialog({
  templateName,
  repeat,
  theme,
  onSave,
  onClose,
}: Props) {
  const { t, locale } = useI18n();
  const app = useAppContext();
  const dialog = useRef<HTMLDialogElement>(null);
  const frequencyInput = useRef<HTMLSelectElement>(null);
  const timeZoneInput = useRef<HTMLInputElement>(null);
  const firstWeekdayInput = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const formId = useId();
  const suggestionsId = useId();
  const [draft, setDraft] = useState(() => {
    const settings = repeat?.settings ?? initialSettings();
    return { ...settings, interval: String(settings.interval) };
  });
  const [timeZones] = useState(() =>
    [...new Set(['UTC', draft.timeZone, ...(Intl.supportedValuesOf?.('timeZone') ?? [])])],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = t('dbx.templates.repeat.title');
  const startWeekday = new Date(`${draft.startDate}T00:00:00Z`).getUTCDay();
  const selectedWeekdays = draft.weekdays ?? (Number.isNaN(startWeekday) ? [] : [startWeekday]);
  const weekdayName = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' });
  const weekdayShortName = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const nextRunLabel = repeat
    ? new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: repeat.settings.timeZone,
      }).format(repeat.nextRunAt)
    : '';

  useEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    frequencyInput.current?.focus();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  const update = (fields: Partial<typeof draft>) => {
    setDraft((current) => ({ ...current, ...fields }));
    setError('');
  };

  const save = async (settings: DbTemplateRepeatSettings | null) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await onSave(settings);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      setBusy(false);
    } finally {
      inFlight.current = false;
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (draft.frequency === 'weekly' && !selectedWeekdays.length) {
      setError(t('dbx.templates.repeat.pickWeekday'));
      firstWeekdayInput.current?.focus();
      return;
    }
    const timeZone = draft.timeZone.trim();
    try {
      if (!timeZone || timeZone.startsWith('+') || timeZone.startsWith('-')) {
        throw new RangeError('Invalid time zone');
      }
      new Intl.DateTimeFormat('en', { timeZone });
    } catch {
      setError(t('dbx.templates.repeat.invalidTimeZone'));
      timeZoneInput.current?.focus();
      return;
    }
    try {
      const settings = normalizeTemplateRepeatSettings({
        ...draft,
        interval: Number(draft.interval),
        timeZone,
        weekdays: draft.frequency === 'weekly' ? selectedWeekdays : undefined,
      });
      void save(settings);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-settings qdb-template-repeat-dialog"
      data-theme={theme ?? app.theme}
      aria-label={title}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!inFlight.current) onClose();
      }}
    >
      <header>
        <div>
          <h2>{title}</h2>
          <p>{templateName}</p>
        </div>
        <button type="button" disabled={busy} aria-label={t('dbx.close')} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <form id={formId} className="qdb-settings-content qdb-repeat-form" onSubmit={submit}>
        <fieldset className="qdb-repeat-fields" disabled={busy}>
          <div className="qdb-repeat-field-row">
            <label>
              {t('dbx.templates.repeat.frequency')}
              <select
                ref={frequencyInput}
                aria-label={t('dbx.templates.repeat.frequency')}
                value={draft.frequency}
                onChange={(event) =>
                  update({ frequency: event.target.value as DbTemplateRepeatSettings['frequency'] })
                }
              >
                {frequencies.map((frequency) => (
                  <option key={frequency} value={frequency}>
                    {t(`dbx.templates.repeat.${frequency}`)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('dbx.templates.repeat.interval')}
              <input
                type="number"
                min={1}
                max={TEMPLATE_REPEAT_MAX_INTERVAL}
                step={1}
                value={draft.interval}
                required
                onChange={(event) => update({ interval: event.target.value })}
              />
            </label>
          </div>
          {draft.frequency === 'weekly' && (
            <fieldset className="qdb-repeat-weekdays">
              <legend>{t('dbx.templates.repeat.weekdays')}</legend>
              <div>
                {weekdays.map((weekday) => {
                  const date = Date.UTC(2025, 0, 5 + weekday);
                  return (
                    <label key={weekday}>
                      <input
                        ref={weekday === 0 ? firstWeekdayInput : undefined}
                        type="checkbox"
                        aria-label={weekdayName.format(date)}
                        checked={selectedWeekdays.includes(weekday)}
                        onChange={(event) =>
                          update({
                            weekdays: event.target.checked
                              ? [...selectedWeekdays, weekday]
                              : selectedWeekdays.filter((day) => day !== weekday),
                          })
                        }
                      />
                      <span aria-hidden="true">{weekdayShortName.format(date)}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          <div className="qdb-repeat-field-row">
            <label>
              {t('dbx.templates.repeat.startDate')}
              <input
                type="date"
                min="0001-01-01"
                max="9999-12-31"
                value={draft.startDate}
                required
                onChange={(event) => update({ startDate: event.target.value })}
              />
            </label>
            <label>
              {t('dbx.templates.repeat.time')}
              <input
                type="time"
                value={draft.time}
                required
                onChange={(event) => update({ time: event.target.value })}
              />
            </label>
          </div>
          <label>
            {t('dbx.templates.repeat.timeZone')}
            <input
              ref={timeZoneInput}
              list={suggestionsId}
              value={draft.timeZone}
              autoCapitalize="off"
              spellCheck={false}
              maxLength={128}
              required
              onChange={(event) => update({ timeZone: event.target.value })}
            />
            <datalist id={suggestionsId}>
              {timeZones.map((zone) => <option key={zone} value={zone} />)}
            </datalist>
          </label>
        </fieldset>
        {repeat && (
          <output className="qdb-repeat-next">
            <Clock3 size={15} aria-hidden="true" />
            {t('dbx.templates.repeat.nextRun', { date: nextRunLabel })}
          </output>
        )}
        {error && (
          <p className="qdb-repeat-error" role="alert">
            {error}
          </p>
        )}
      </form>
      <footer>
        {repeat && (
          <button type="button" className="qdb-danger" disabled={busy} onClick={() => void save(null)}>
            {t('dbx.templates.repeat.stop')}
          </button>
        )}
        <button type="button" disabled={busy} onClick={onClose}>
          {t('dbx.cancel')}
        </button>
        <button type="submit" className="qdb-primary" form={formId} disabled={busy}>
          {t(busy ? 'dbx.saving' : 'dbx.save')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
