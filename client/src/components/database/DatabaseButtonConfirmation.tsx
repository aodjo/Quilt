import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigationType, type Location, type NavigationType } from 'react-router-dom';

export interface DatabaseButtonConfirmation {
  locationKey: string;
  navigationId?: string;
  message: string;
  accept: string;
  cancel: string;
  fallbackError: string;
  trigger: HTMLButtonElement | null;
  onAccept: () => Promise<DatabaseButtonConfirmation | void>;
  onCancel: () => void;
}

interface ScopedConfirmation {
  request: DatabaseButtonConfirmation;
  locationKey: string;
  navigationId?: string;
}

export function databaseButtonNavigationOptions(navigationId?: string) {
  return navigationId ? { state: { databaseButtonNavigationId: navigationId } } : undefined;
}

function confirmationAtLocation(current: ScopedConfirmation | undefined, location: Location, navigationType: NavigationType) {
  if (!current || current.locationKey === location.key) return current;
  if (navigationType !== 'POP' && current.navigationId && current.navigationId === location.state?.databaseButtonNavigationId)
    return { ...current, locationKey: location.key };
}

const ConfirmationContext = createContext<{
  show: (confirmation: DatabaseButtonConfirmation) => void;
  getLocation: () => Location;
} | null>(null);

export function useDatabaseButtonConfirmation() {
  const context = useContext(ConfirmationContext);
  if (!context) throw new Error('Database button confirmation is unavailable');
  return context;
}

export function DatabaseButtonConfirmationProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const [confirmation, setConfirmation] = useState<ScopedConfirmation>();
  const active = useRef({ location, navigationType });
  useLayoutEffect(() => {
    active.current = { location, navigationType };
    setConfirmation((current) => confirmationAtLocation(current, location, navigationType));
  }, [location, navigationType]);
  const show = useCallback((request: DatabaseButtonConfirmation) => {
    const scoped = confirmationAtLocation({
      request,
      locationKey: request.locationKey,
      navigationId: request.navigationId,
    }, active.current.location, active.current.navigationType);
    if (scoped) setConfirmation(scoped);
  }, []);
  const getLocation = useCallback(() => active.current.location, []);
  const visible = confirmationAtLocation(confirmation, location, navigationType)?.request;
  return (
    <ConfirmationContext.Provider value={{ show, getLocation }}>
      {children}
      {visible && (
        <ConfirmationDialog confirmation={visible} onFinish={(next) => setConfirmation((current) => {
          const scoped = confirmationAtLocation(current, active.current.location, active.current.navigationType);
          if (scoped?.request !== visible) return scoped;
          return next ? { request: next, locationKey: scoped.locationKey, navigationId: next.navigationId } : undefined;
        })} />
      )}
    </ConfirmationContext.Provider>
  );
}

function ConfirmationDialog({ confirmation, onFinish }: {
  confirmation: DatabaseButtonConfirmation;
  onFinish: (next?: DatabaseButtonConfirmation | void) => void;
}) {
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
      onFinish(await confirmation.onAccept());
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
    onFinish();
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
