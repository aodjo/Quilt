import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, type Location } from 'react-router-dom';

interface Confirmation {
  locationKey: string;
  navigationId?: string;
  message: string;
  accept: string;
  cancel: string;
  fallbackError: string;
  trigger: HTMLButtonElement | null;
  onAccept: () => Promise<void>;
  onCancel: () => void;
}

interface ScopedConfirmation {
  request: Confirmation;
  locationKey: string;
  navigationId?: string;
}

export function databaseButtonNavigationOptions(navigationId?: string) {
  return navigationId ? { state: { databaseButtonNavigationId: navigationId } } : undefined;
}

function confirmationAtLocation(current: ScopedConfirmation | undefined, location: Location) {
  if (!current || current.locationKey === location.key) return current;
  if (current.navigationId && current.navigationId === location.state?.databaseButtonNavigationId)
    return { request: current.request, locationKey: location.key };
}

const ConfirmationContext = createContext<(confirmation: Confirmation) => void>(() => {
  throw new Error('Database button confirmation is unavailable');
});

export const useDatabaseButtonConfirmation = () => useContext(ConfirmationContext);

export function DatabaseButtonConfirmationProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const [confirmation, setConfirmation] = useState<ScopedConfirmation>();
  const active = useRef(location);
  useLayoutEffect(() => {
    active.current = location;
    setConfirmation((current) => confirmationAtLocation(current, location));
  }, [location]);
  const show = useCallback((request: Confirmation) => {
    const scoped = confirmationAtLocation({
      request,
      locationKey: request.locationKey,
      navigationId: request.navigationId,
    }, active.current);
    if (scoped) setConfirmation(scoped);
  }, []);
  const visible = confirmationAtLocation(confirmation, location)?.request;
  return (
    <ConfirmationContext.Provider value={show}>
      {children}
      {visible && (
        <ConfirmationDialog confirmation={visible}
          onClose={() => setConfirmation((current) => current?.request === visible ? undefined : current)} />
      )}
    </ConfirmationContext.Provider>
  );
}

function ConfirmationDialog({ confirmation, onClose }: { confirmation: Confirmation; onClose: () => void }) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      element.close();
      if (confirmation.trigger?.isConnected) confirmation.trigger.focus({ preventScroll: true });
    };
  }, [confirmation]);
  const accept = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await confirmation.onAccept();
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : confirmation.fallbackError);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const cancel = () => {
    if (pending.current) return;
    confirmation.onCancel();
    onClose();
  };
  return createPortal(
    <dialog ref={dialog} className="qdb-property-dialog qdb-button-confirm-dialog" aria-labelledby={id}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); cancel(); }}>
      <header><h2 id={id}>{confirmation.message}</h2></header>
      {error && <p role="alert" className="qdb-property-error">{error}</p>}
      <footer>
        <button type="button" autoFocus disabled={busy} onClick={cancel}>{confirmation.cancel}</button>
        <button type="button" className="qdb-property-primary" disabled={busy}
          onClick={() => void accept()}>{confirmation.accept}</button>
      </footer>
    </dialog>,
    document.body,
  );
}
