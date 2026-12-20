import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, FileText, Folder, Search } from 'lucide-react';
import { useI18n } from '../../i18n';
import { normalizeSearch } from '../../lib/searchText';
import './database-move-dialog.css';

export interface DatabaseMoveDestination {
  id: string;
  title: string;
  icon?: string;
  path?: string;
}

interface Props {
  candidates: readonly DatabaseMoveDestination[];
  currentParentId: string | null;
  allowTopLevel?: boolean;
  topLevelLabel: string;
  loading?: boolean;
  loadError?: string;
  workspacePicker?: (busy: boolean) => ReactNode;
  onMove: (parentId: string | null) => Promise<void>;
  onClose: () => void;
}

export function DatabaseMoveDialog({
  candidates, currentParentId, allowTopLevel, topLevelLabel, loading, loadError, workspacePicker, onMove, onClose,
}: Props) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    search.current?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const searchTerm = normalizeSearch(query.trim());
  const destinations: Array<Omit<DatabaseMoveDestination, 'id'> & { id: string | null }> = [
    ...(allowTopLevel && currentParentId !== null ? [{ id: null, title: topLevelLabel }] : []),
    ...candidates.filter(({ id }) => id !== currentParentId),
  ];
  const available = loading || loadError ? [] : destinations.filter((destination) =>
    normalizeSearch(destination.title || t('common.untitled')).includes(searchTerm) ||
    !!destination.path && normalizeSearch(destination.path).includes(searchTerm));
  const active = selectedId === undefined
    ? searchTerm && available.length ? 0 : -1
    : available.findIndex((destination) => destination.id === selectedId);

  const submit = async (targetId: string | null) => {
    if (submitting.current) return;
    submitting.current = true;
    setSelectedId(targetId);
    setBusy(true);
    setError('');
    try {
      await onMove(targetId);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t('dbx.moveDialog.failed'));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-move-dialog"
      data-database-move-dialog=""
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault();
        if (!submitting.current) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (!submitting.current) onClose();
      }}
    >
      <div className="qdb-move-content">
        <h2 id={`${id}-title`}>{t('dbx.moveDialog.title')}</h2>
        <div className="qdb-move-search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={search}
            data-database-move-search=""
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={true}
            aria-controls={`${id}-destinations`}
            aria-activedescendant={active < 0 ? undefined : `${id}-destination-${active}`}
            aria-label={t('dbx.moveDialog.search')}
            placeholder={t('dbx.moveDialog.search')}
            value={query}
            readOnly={busy}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedId(undefined);
              setError('');
              if (list.current) list.current.scrollTop = 0;
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                const target = available[active];
                if (target) void submit(target.id);
                return;
              }
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
              event.preventDefault();
              if (busy || !available.length) return;
              const step = event.key === 'ArrowDown' ? 1 : -1;
              const next = active < 0 && step < 0
                ? available.length - 1
                : (active + step + available.length) % available.length;
              setSelectedId(available[next].id);
              setError('');
              document.getElementById(`${id}-destination-${next}`)?.scrollIntoView({ block: 'nearest' });
            }}
          />
        </div>
        <div
          id={`${id}-destinations`}
          ref={list}
          role="listbox"
          aria-label={t('dbx.moveDialog.destinations')}
          aria-busy={!!loading}
          className="qdb-move-destinations"
        >
          {available.map(({ id: targetId, title, icon, path }, index) => (
            <div
              key={targetId ?? ''}
              id={`${id}-destination-${index}`}
              role="option"
              aria-selected={index === active}
              aria-disabled={busy || undefined}
              className="qdb-move-destination"
              data-database-move-destination={targetId ?? 'root'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (submitting.current) return;
                search.current?.focus({ preventScroll: true });
                void submit(targetId);
              }}
            >
              <span className="qdb-move-destination-icon" aria-hidden="true">
                {targetId === null ? <Folder size={17} /> :
                  icon && /\p{Extended_Pictographic}/u.test(icon) ? icon : <FileText size={17} />}
              </span>
              <span className="qdb-move-destination-label">
                {title || t('common.untitled')}
                {path && path !== title && <small>{path}</small>}
              </span>
              {index === active && <Check size={16} className="qdb-move-selected" aria-hidden="true" />}
            </div>
          ))}
        </div>
        {loading && <p className="qdb-move-message" role="status">{t('common.loading')}</p>}
        {!loading && !loadError && !available.length && (
          <p className="qdb-move-message" role="status">
            {t(searchTerm ? 'search.noResults' : 'dbx.moveDialog.noDestinations')}
          </p>
        )}
        {(loadError || error) && <p className="qdb-move-error" role="alert">{loadError || error}</p>}
        {workspacePicker?.(busy)}
        <footer>
          {busy && <p className="qdb-move-message" role="status" data-database-move-pending="">{t('dbx.moveDialog.moving')}</p>}
          <button type="button" onClick={onClose} disabled={busy}>{t('dbx.cancel')}</button>
        </footer>
      </div>
    </dialog>,
    document.body,
  );
}
