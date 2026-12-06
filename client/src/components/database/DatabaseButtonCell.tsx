import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import type { DbButtonCreatedItem, DbButtonSettings, DbProperty } from '../../../../worker/src/lib/database-types';
import { databaseButtonUrl } from '../../../../worker/src/lib/database-button';
import { useI18n } from '../../i18n';

export type RunDatabaseButton = (propertyId: string, expected: DbButtonSettings, requestId?: string) => Promise<DbButtonCreatedItem | undefined>;
export type RunDatabaseRowButton = (rowId: string, ...args: Parameters<RunDatabaseButton>) => ReturnType<RunDatabaseButton>;

export function DatabaseButtonCell({ property, run }: { property: DbProperty; run?: RunDatabaseButton }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const headingId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const press = useRef<{ settings: string; requestId: string } | undefined>(undefined);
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
    let tab: Window | null = null;
    try {
      const destination = settings.open;
      const url = destination?.kind === 'url' ? databaseButtonUrl(destination.url) : null;
      if (destination?.kind === 'url') {
        if (!url) throw new Error(t('dbx.button.open.invalidAddress'));
        // Reserve the tab in the click, before the asynchronous permission and write checks.
        tab = window.open('about:blank', '_blank');
        if (!tab) throw new Error(t('dbx.button.open.popupBlocked'));
        tab.opener = null;
      }
      const hasEffects = !!(settings.create || settings.notify || settings.editPages?.length);
      if (hasEffects) {
        const signature = JSON.stringify(settings);
        if (press.current?.settings !== signature) press.current = { settings: signature, requestId: crypto.randomUUID() };
      }
      const created = await run(property.id, settings, hasEffects ? press.current?.requestId : undefined);
      if (tab && !tab.closed && url) tab.location.replace(url);
      if (destination?.kind === 'page') navigate(`/${encodeURIComponent(destination.pageId)}`);
      if (destination?.kind === 'created') {
        if (!created) throw new Error(t('dbx.button.create.missingCreated'));
        if (destination.mode === 'page') navigate(`/${encodeURIComponent(created.pageId)}`);
        else {
          const path = `/${encodeURIComponent(created.databaseId)}`;
          const query = new URLSearchParams(location.pathname === path ? location.search : '');
          query.set('row', created.rowId);
          query.set('rowMode', destination.mode);
          navigate(`${path}?${query}`);
        }
      }
      press.current = undefined;
      setConfirmation(undefined);
    } catch (cause) {
      tab?.close();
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
        disabled={!run || (!settings?.edits?.length && !settings?.open && !settings?.create &&
          !settings?.notify && !settings?.editPages?.length) || busy}
        aria-busy={busy || undefined}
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
