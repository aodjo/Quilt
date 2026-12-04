import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import './row-hierarchy.css';

interface Props {
  mode: 'rename' | 'delete';
  label: string;
  onConfirm: (name: string) => Promise<unknown>;
  onClose: () => void;
}

export function DatabaseViewActionDialog({ mode, label, onConfirm, onClose }: Props) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [name, setName] = useState(label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleting = mode === 'delete';
  const title = t(deleting ? 'dbx.viewMenu.delete' : 'dbx.viewMenu.rename');

  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const submit = async () => {
    if (submitting.current || (!deleting && !name.trim())) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await onConfirm(name.trim());
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-settings qdb-hierarchy-dialog"
      aria-label={title}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!submitting.current) onClose();
      }}
    >
      <header>
        <h2>{title}</h2>
      </header>
      <section className="qdb-settings-content">
        {deleting ? (
          <p>{t('dbx.viewMenu.deleteDescription', { name: label })}</p>
        ) : (
          <label>
            {t('dbx.viewName')}
            <input
              aria-label={t('dbx.viewName')}
              autoFocus
              maxLength={100}
              disabled={busy}
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) void submit();
              }}
            />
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
          disabled={busy || (!deleting && !name.trim())}
          onClick={() => void submit()}
        >
          {t(deleting ? 'dbx.viewMenu.confirmDelete' : 'dbx.save')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
