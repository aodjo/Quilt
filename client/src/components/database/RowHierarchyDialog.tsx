import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DbData, DbRow } from '../../lib/api';
import { useI18n } from '../../i18n';

export function RowHierarchyDialog({
  data,
  row,
  mode,
  descendants,
  onSave,
  onClose,
}: {
  data: DbData;
  row: DbRow;
  mode: 'parent' | 'delete';
  descendants: ReadonlySet<string>;
  onSave: (parentRowId: string | null) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [parent, setParent] = useState(row.parentRowId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleting = mode === 'delete';
  const titleProperty = data.schema.properties.find((property) => property.type === 'title')!.id;
  const rowTitle = (row: DbRow) => String(row.cells[titleProperty] || t('common.untitled'));
  const candidates = deleting
    ? []
    : data.rows
        .filter((candidate) => candidate.id !== row.id && !descendants.has(candidate.id))
        .map((candidate) => ({ id: candidate.id, title: rowTitle(candidate) }))
        .sort((left, right) => left.title.localeCompare(right.title, locale));
  const validParent = !parent || candidates.some(({ id }) => id === parent);
  const title = t(deleting ? 'dbx.subItems.delete' : 'dbx.subItems.setParent');

  useEffect(() => {
    const element = dialog.current!;
    const previousFocus = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await onSave(parent || null);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      setBusy(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-settings qdb-hierarchy-dialog"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header>
        <h2>{title}</h2>
      </header>
      <section className="qdb-settings-content">
        {deleting ? (
          <p>
            {t('dbx.subItems.deleteDescription', { name: rowTitle(row), count: descendants.size })}
          </p>
        ) : (
          <label>
            {t('dbx.subItems.parent')}
            <select
              aria-label={t('dbx.subItems.parent')}
              value={parent}
              disabled={busy}
              onChange={(event) => setParent(event.target.value)}
            >
              <option value="">{t('dbx.subItems.noParent')}</option>
              {candidates.map(({ id, title }) => (
                <option key={id} value={id}>
                  {title}
                </option>
              ))}
            </select>
          </label>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
      <footer>
        <button type="button" disabled={busy} onClick={onClose}>
          {t('dbx.cancel')}
        </button>
        <button
          type="button"
          className={deleting ? 'qdb-danger' : 'qdb-primary'}
          disabled={busy || (!deleting && (!validParent || parent === (row.parentRowId ?? '')))}
          onClick={() => void save()}
        >
          {t(deleting ? 'dbx.deleteRow' : 'dbx.save')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
