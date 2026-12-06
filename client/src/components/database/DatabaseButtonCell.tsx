import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DbButtonSettings, DbProperty } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';

export type RunDatabaseButton = (propertyId: string, expected: DbButtonSettings) => Promise<unknown>;
export type RunDatabaseRowButton = (rowId: string, propertyId: string, expected: DbButtonSettings) => Promise<unknown>;

export function DatabaseButtonCell({ property, run }: { property: DbProperty; run?: RunDatabaseButton }) {
  const { t } = useI18n();
  const headingId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [confirmation, setConfirmation] = useState<DbButtonSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (!confirmation || !dialog.current) return;
    const element = dialog.current;
    const trigger = button.current;
    element.showModal();
    return () => {
      element.close();
      trigger?.focus({ preventScroll: true });
    };
  }, [confirmation]);

  const execute = async (settings: DbButtonSettings) => {
    if (!run || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await run(property.id, settings);
      setConfirmation(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.button.failed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const cancel = () => {
    if (pending.current) return;
    setConfirmation(undefined);
    setError('');
  };
  const settings = property.button;

  return (
    <span className="qdb-button-cell">
      <button ref={button} type="button" className="qdb-button-trigger" data-database-button=""
        disabled={!run || !settings?.edits?.length || busy} aria-busy={busy || undefined}
        aria-haspopup={settings?.confirm ? 'dialog' : undefined}
        onClick={(event) => {
          event.stopPropagation();
          if (!settings) return;
          if (settings.confirm) {
            setError('');
            setConfirmation(settings);
          } else void execute(settings);
        }}>
        {settings?.label || property.name}
      </button>
      {!confirmation && error && <span role="alert" className="qdb-property-error">{error}</span>}
      {confirmation?.confirm && createPortal(
        <dialog ref={dialog} className="qdb-property-dialog qdb-button-confirm-dialog" aria-labelledby={headingId}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onCancel={(event) => { event.preventDefault(); event.stopPropagation(); cancel(); }}>
          <header><h2 id={headingId}>{confirmation.confirm.message}</h2></header>
          {error && <p role="alert" className="qdb-property-error">{error}</p>}
          <footer>
            <button type="button" autoFocus disabled={busy} onClick={cancel}>{confirmation.confirm.cancel}</button>
            <button type="button" className="qdb-property-primary" disabled={busy}
              onClick={() => void execute(confirmation)}>{confirmation.confirm.accept}</button>
          </footer>
        </dialog>,
        document.body,
      )}
    </span>
  );
}
