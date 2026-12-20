import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

export const workspaceNavigationId = 'quilt-workspace-navigation';
const compactQuery = '(max-width: 800px)';

function subscribeToCompact(change: () => void) {
  const media = window.matchMedia(compactQuery);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
}

function isCompact() {
  return window.matchMedia(compactQuery).matches;
}

interface NavigationControl {
  open: boolean;
  openFrom: (button: HTMLButtonElement) => void;
}

export const WorkspaceNavigationContext = createContext<NavigationControl | null>(null);

export function useWorkspaceNavigation(routeKey: string, workspaceId: string) {
  const compact = useSyncExternalStore(subscribeToCompact, isCompact, () => false);
  const key = JSON.stringify([routeKey, workspaceId]);
  const [entry, setEntry] = useState<string>();
  if (entry !== undefined && (!compact || entry !== key)) setEntry(undefined);
  const open = compact && entry === key;

  const sidebar = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const wasOpen = useRef(false);

  const openFrom = (button: HTMLButtonElement) => {
    if (!compact) return;
    opener.current = button;
    setEntry(key);
  };

  const close = useCallback((returnFocus = true) => {
    restoreFocus.current = returnFocus;
    setEntry(undefined);
  }, []);

  useLayoutEffect(() => {
    if (open) {
      sidebar.current?.querySelector<HTMLElement>('[data-workspace-navigation-close]')?.focus({ preventScroll: true });
    } else if (wasOpen.current) {
      const button = opener.current;
      if (restoreFocus.current && button?.getClientRects().length) button.focus({ preventScroll: true });
      else if (sidebar.current?.contains(document.activeElement) || document.activeElement === document.body)
        main.current?.focus({ preventScroll: true });
      restoreFocus.current = false;
      opener.current = null;
    }
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const nav = sidebar.current;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!nav || target?.closest('dialog, [role="dialog"], .modal-overlay, .context-menu')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'Tab' && nav.contains(target)) {
        const controls = Array.from(nav.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]'))
          .filter((element) => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0);
        const first = controls[0], last = controls.at(-1);
        const next = event.shiftKey && target === first ? last : !event.shiftKey && target === last ? first : undefined;
        if (next) {
          event.preventDefault();
          next.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, open]);

  return { compact, open, openFrom, close, sidebar, main };
}
