import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { DbButtonConfirmation, DbButtonConfirmationPhase, DbButtonPhase, DbButtonSettings, DbData, DbProperty } from '../../../../worker/src/lib/database-types';
import { databaseButtonExecution, databaseButtonNeedsBeforeConfirmation, databaseButtonOpenings, databaseButtonSteps, databaseButtonUrl, databaseButtonUsesSequence } from '../../../../worker/src/lib/database-button';
import { useI18n } from '../../i18n';
import { useAppContext } from '../../App';
import { pagePeekLocation } from '../../lib/pagePeek';
import { databaseButtonNavigationOptions, useDatabaseButtonConfirmation, type DatabaseButtonConfirmation } from './DatabaseButtonConfirmation';

type ButtonResult = Pick<DbData,
  'buttonCreatedItem' | 'buttonCreatedItems' | 'buttonOpened' | 'buttonOpenedUrl' | 'buttonConfirmationMessage'>;

export type RunDatabaseButton = (
  propertyId: string, expected: DbButtonSettings, requestId?: string, phase?: DbButtonPhase,
) => Promise<ButtonResult>;
export type RunDatabaseRowButton = (rowId: string, ...args: Parameters<RunDatabaseButton>) => ReturnType<RunDatabaseButton>;

export function databaseButtonDestination(result: ButtonResult, settings: DbButtonSettings, phase?: DbButtonPhase) {
  if (result.buttonOpened) return result.buttonOpened;
  if (phase !== 'beforeConfirmation' && !databaseButtonUsesSequence(settings) && settings.open?.kind !== 'variable')
    return settings.open;
}

export function DatabaseButtonCell({ property, run }: { property: DbProperty; run?: RunDatabaseButton }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { pages } = useAppContext();
  const { show: confirm, getLocation } = useDatabaseButtonConfirmation();
  const button = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const press = useRef<{ settings: string; requestId: string } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const execute = async (settings: DbButtonSettings, phase?: DbButtonPhase) => {
    if (!run || pending.current) return;
    const execution = databaseButtonExecution(settings, phase);
    if (!execution) throw new Error(t('dbx.button.failed'));
    pending.current = true;
    setBusy(true);
    setError('');
    let tab: Window | null = null;
    try {
      const openings = databaseButtonOpenings(settings);
      const externalOpening = execution.steps
        .map((step) => openings.get(step)).find((target) => target?.kind === 'url');
      if (externalOpening) {
        if (!databaseButtonUrl(externalOpening.url)) throw new Error(t('dbx.button.open.invalidAddress'));
        // Reserve the tab in the click, before the asynchronous permission and write checks.
        tab = window.open('about:blank', '_blank');
        if (!tab) throw new Error(t('dbx.button.open.popupBlocked'));
        tab.opener = null;
      }
      const needsReceipt = phase !== undefined || databaseButtonUsesSequence(settings);
      if (needsReceipt) {
        const signature = JSON.stringify(settings);
        if (press.current?.settings !== signature) press.current = { settings: signature, requestId: crypto.randomUUID() };
      }
      const result = await run(property.id, settings, needsReceipt ? press.current?.requestId : undefined, phase);
      if (execution.steps.includes('notify') && settings.notify?.recipients.kind === 'people' && settings.notify.recipients.includeActor)
        window.dispatchEvent(new Event('quilt:button-notification'));
      const destination = databaseButtonDestination(result, settings, phase);
      const navigationId = execution.confirmation ? press.current?.requestId : undefined;
      const navigation = databaseButtonNavigationOptions(navigationId);
      const location = getLocation();
      if (tab && !tab.closed) {
        const address = result.buttonOpenedUrl ?? (destination?.kind === 'url' ? destination.url : '');
        const url = databaseButtonUrl(address);
        if (!url) throw new Error(t('dbx.button.open.invalidAddress'));
        tab.location.replace(url);
      }
      if (destination?.kind === 'page') {
        const { pageId, mode } = destination;
        const path = `/${encodeURIComponent(pageId)}`;
        if ((mode === 'center' || mode === 'side') && pages[pageId]?.type === 'doc' && !pages[pageId]?.wrappedKey &&
            !location.pathname.startsWith('/l/') && location.pathname !== path) {
          navigate(pagePeekLocation(location, { pageId, mode }), { ...navigation, replace: true, preventScrollReset: true });
        } else navigate(path, navigation);
      }
      if (destination?.kind === 'created') {
        const created = destination.creationId === undefined ? result.buttonCreatedItem :
          Object.entries(result.buttonCreatedItems ?? {}).find(([id]) => id === destination.creationId)?.[1];
        if (!created) throw new Error(t('dbx.button.create.missingCreated'));
        if (destination.mode === 'page') navigate(`/${encodeURIComponent(created.pageId)}`, navigation);
        else {
          const path = `/${encodeURIComponent(created.databaseId)}`;
          const query = new URLSearchParams(location.pathname === path ? pagePeekLocation(location).search : '');
          query.set('row', created.rowId);
          query.set('rowMode', destination.mode);
          query.delete('rowPreview');
          navigate(`${path}?${query}`, navigation);
        }
      }
      if (!execution.confirmation) press.current = undefined;
      return result;
    } catch (cause) {
      tab?.close();
      throw cause;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const start = async (settings: DbButtonSettings) => {
    if (pending.current) return;
    setError('');
    const locationKey = getLocation().key;
    const trigger = button.current;
    const confirmation = (
      settings: DbButtonConfirmation, result: ButtonResult | undefined, navigationId: string | undefined,
      onAccept: DatabaseButtonConfirmation['onAccept'],
    ): DatabaseButtonConfirmation => {
      const message = typeof settings.message === 'string' ? settings.message : result?.buttonConfirmationMessage;
      if (message === undefined) throw new Error(t('dbx.button.failed'));
      return {
        ...settings, message: message || t('dbx.button.confirmDefault'), locationKey, navigationId, trigger,
        fallbackError: t('dbx.button.failed'), onAccept, onCancel: () => { press.current = undefined; },
      };
    };
    const advance = async (phase: DbButtonConfirmationPhase): Promise<DatabaseButtonConfirmation | void> => {
      const execution = databaseButtonExecution(settings, phase);
      const result = await execute(settings, phase);
      if (execution?.confirmation && execution.nextPhase) {
        const next = execution.nextPhase;
        return confirmation(execution.confirmation, result, press.current?.requestId, () => advance(next));
      }
    };
    if (settings.confirmations?.length) {
      const first = await advance('confirmation:0');
      if (first) confirm(first);
    } else if (settings.confirm) {
      const staged = databaseButtonNeedsBeforeConfirmation(settings);
      const result = staged ? await execute(settings, 'beforeConfirmation') : undefined;
      confirm(confirmation(settings.confirm, result, staged ? press.current?.requestId : undefined, async () => {
        await execute(settings, staged ? 'afterConfirmation' : undefined);
      }));
    } else await execute(settings);
  };
  const settings = property.button;

  return (
    <span className="qdb-button-cell">
      <button ref={button} type="button" className="qdb-button-trigger" data-database-button=""
        disabled={!run || !settings || !databaseButtonSteps(settings).length || busy}
        aria-busy={busy || undefined}
        aria-haspopup={settings?.confirm || settings?.confirmations?.length ? 'dialog' : undefined}
        onClick={(event) => {
          event.stopPropagation();
          if (!settings) return;
          void start(settings).catch((cause) => setError(cause instanceof Error ? cause.message : t('dbx.button.failed')));
        }}>
        {settings?.label || property.name}
      </button>
      {error && <span role="alert" className="qdb-property-error">{error}</span>}
    </span>
  );
}
