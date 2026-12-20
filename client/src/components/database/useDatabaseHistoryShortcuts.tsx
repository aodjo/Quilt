import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useI18n } from '../../i18n';
import { ApiError } from '../../lib/api';
import type { DatabaseHistoryDirection as Direction } from '../../lib/databaseActionHistory';

type Status = { direction: Direction; message: string; error: boolean };

export function databaseHistoryShortcut(event: KeyboardEvent): Direction | undefined {
  if (event.defaultPrevented || event.isComposing) return;
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.isContentEditable ||
      target.closest('input,textarea,select,dialog,[role="dialog"],[popover]')) return;
  const key = event.key.toLowerCase();
  const z = key === 'z' || event.code === 'KeyZ';
  const y = key === 'y' || event.code === 'KeyY';
  const standard = (event.ctrlKey || event.metaKey) && !event.altKey;
  const altUndo = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
    key === 'backspace' && navigator.userAgent.includes('Windows');
  return altUndo ? 'undo' : standard && z ? (event.shiftKey ? 'redo' : 'undo')
    : standard && y && !event.shiftKey ? 'redo' : undefined;
}

export function useDatabaseHistoryShortcuts(
  history: { run: (direction: Direction) => Promise<boolean>; busy: boolean; canUndo: boolean; canRedo: boolean },
  enabled: boolean,
  afterChange?: () => Promise<void>,
) {
  const { t } = useI18n();
  const [status, setStatus] = useState<Status>();
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(undefined), status.error ? 6500 : 3500);
    return () => window.clearTimeout(timer);
  }, [status]);

  const run = async (direction: Direction, surface?: HTMLElement) => {
    if (!enabled) return;
    setStatus(undefined);
    try {
      const saved = await history.run(direction);
      if (!saved) return;
      await afterChange?.();
      setStatus({ direction, message: t(direction === 'undo' ? 'dbx.history.undone' : 'dbx.history.redone'), error: false });
      if (surface) requestAnimationFrame(() => {
        if (surface.isConnected && document.activeElement === document.body)
          surface.querySelector<HTMLElement>('[role="grid"] td[data-property-id][tabindex="0"]')?.focus({ preventScroll: true });
      });
    } catch (cause) {
      setStatus({ direction, error: true, message: t(cause instanceof ApiError && cause.status === 409
        ? 'dbx.history.conflict' : 'dbx.history.failed') });
    }
  };

  const onKeyDownCapture = (event: ReactKeyboardEvent<HTMLElement>) => {
    const direction = databaseHistoryShortcut(event.nativeEvent);
    if (!direction || !(event.target instanceof HTMLElement) ||
        event.target.closest('[data-database-history-surface]') !== event.currentTarget) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && enabled && (history.busy || (direction === 'undo' ? history.canUndo : history.canRedo)))
      void run(direction, event.currentTarget);
  };

  const feedback = status && enabled ? (
    <p className={`qdb-view-link-status${status.error ? ' qdb-history-error' : ''}`}
      data-database-history-status={status.error ? undefined : ''}
      data-database-history-error={status.error ? '' : undefined}
      data-database-history-direction={status.direction} role={status.error ? 'alert' : 'status'}>
      {status.message}
    </p>
  ) : null;

  return { onKeyDownCapture, feedback, run };
}
