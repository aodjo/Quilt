import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import {
  CalendarDays,
  ChevronDown,
  Database,
  FileText,
  GalleryHorizontalEnd,
  LayoutList,
  LoaderCircle,
  SquareKanban,
  Table2,
} from 'lucide-react';
import { useI18n } from '../i18n';
import './page-starter.css';

export type PageStarterView = 'table' | 'board' | 'gallery' | 'list' | 'calendar';

export interface PageStarterProps {
  disabled?: boolean;
  onStartWriting: () => void;
  onConvert: (view: PageStarterView) => Promise<void>;
}

const layouts = [
  { view: 'table', Icon: Table2 },
  { view: 'board', Icon: SquareKanban },
  { view: 'gallery', Icon: GalleryHorizontalEnd },
  { view: 'list', Icon: LayoutList },
  { view: 'calendar', Icon: CalendarDays },
] as const;

/** Starter actions for an otherwise empty, editable page. */
export function PageStarter({ disabled = false, onStartWriting, onConvert }: PageStarterProps) {
  const { t } = useI18n();
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const retryRef = useRef<HTMLButtonElement>(null);
  const initialOptionRef = useRef(0);
  const convertingRef = useRef(false);
  const mountedRef = useRef(true);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<PageStarterView | null>(null);
  const [failedView, setFailedView] = useState<PageStarterView | null>(null);
  const unavailable = disabled || busy !== null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[initialOptionRef.current]?.focus();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  useEffect(() => {
    if (failedView && !unavailable) retryRef.current?.focus();
  }, [failedView, unavailable]);

  function closeMenu(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }

  function openMenu(index: number) {
    if (unavailable || convertingRef.current) return;
    initialOptionRef.current = index;
    setOpen(true);
    if (open) optionRefs.current[index]?.focus();
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const index = optionRefs.current.findIndex((option) => option === document.activeElement);
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowDown':
        nextIndex = (index + 1) % layouts.length;
        break;
      case 'ArrowUp':
        nextIndex = (index - 1 + layouts.length) % layouts.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = layouts.length - 1;
        break;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      case 'Tab':
        closeMenu();
        return;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    optionRefs.current[nextIndex]?.focus();
  }

  async function convert(view: PageStarterView) {
    // React state alone does not prevent two clicks within the same render.
    if (disabled || convertingRef.current) return;
    convertingRef.current = true;
    setBusy(view);
    setFailedView(null);
    closeMenu();
    try {
      await onConvert(view);
    } catch {
      if (mountedRef.current) {
        setFailedView(view);
      }
    } finally {
      convertingRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  return (
    <div
      className="page-starter"
      ref={rootRef}
      role="group"
      aria-label={t('pageStarter.label')}
      aria-busy={busy !== null}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) closeMenu();
      }}
    >
      <div className="page-starter-actions">
        <button
          type="button"
          className="page-starter-writing"
          disabled={unavailable}
          onClick={() => {
            if (!convertingRef.current) onStartWriting();
          }}
        >
          <FileText size={16} aria-hidden="true" />
          {t('pageStarter.emptyPage')}
        </button>
        <div className="page-starter-database">
          <button
            ref={triggerRef}
            type="button"
            className="page-starter-database-trigger"
            disabled={unavailable}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={() => {
              if (open) closeMenu();
              else openMenu(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                openMenu(event.key === 'ArrowUp' ? layouts.length - 1 : 0);
              }
            }}
          >
            <Database size={16} aria-hidden="true" />
            {t('pageStarter.database')}
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          {open && (
            <ul
              id={menuId}
              className="page-starter-layouts"
              role="menu"
              aria-label={t('pageStarter.chooseLayout')}
              onKeyDown={handleMenuKeyDown}
            >
              {layouts.map(({ view, Icon }, index) => (
                <li key={view} role="none">
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    disabled={unavailable}
                    ref={(element) => {
                      optionRefs.current[index] = element;
                    }}
                    onClick={() => void convert(view)}
                  >
                    <Icon size={17} aria-hidden="true" />
                    <span>{t(`pageStarter.${view}`)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {busy && (
        <p className="page-starter-status" role="status">
          <LoaderCircle size={14} aria-hidden="true" />
          {t('pageStarter.creating')}
        </p>
      )}
      {failedView && (
        <div className="page-starter-error" role="alert">
          <span>{t('pageStarter.failed')}</span>
          <button
            ref={retryRef}
            type="button"
            disabled={unavailable}
            onClick={() => void convert(failedView)}
          >
            {t('pageStarter.retry')}
          </button>
        </div>
      )}
    </div>
  );
}
