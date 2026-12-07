import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import './row-hierarchy.css';

interface Props {
  mode: 'rename' | 'delete' | 'deleteForm' | 'deleteProperty' | 'deletePairedProperty' | 'purgeProperty' | 'purgeProperties' | 'removeSorts';
  label: string;
  onConfirm: (name: string) => Promise<unknown>;
  onClose: () => void;
}

const destructiveActions = {
  delete: {
    title: 'dbx.viewMenu.delete', description: 'dbx.viewMenu.deleteDescription', confirm: 'dbx.viewMenu.confirmDelete',
  },
  deleteForm: {
    title: 'dbx.form.deleteViewTitle', description: 'dbx.form.deleteViewDescription', confirm: 'dbx.form.deleteViewConfirm',
  },
  deleteProperty: {
    title: 'dbx.property.delete', description: 'dbx.property.confirmDelete', confirm: 'dbx.property.deleteConfirm',
  },
  deletePairedProperty: {
    title: 'dbx.property.delete', description: 'dbx.property.confirmPairedDelete', confirm: 'dbx.property.deleteConfirm',
  },
  purgeProperty: {
    title: 'dbx.deletedProperties.purgeTitle', description: 'dbx.deletedProperties.purgeDescription', confirm: 'dbx.deletedProperties.confirmPurge',
  },
  purgeProperties: {
    title: 'dbx.deletedProperties.purgeAllTitle', description: 'dbx.deletedProperties.purgeAllDescription', confirm: 'dbx.deletedProperties.confirmPurge',
  },
  removeSorts: {
    title: 'dbx.table.removeSorts', description: undefined, confirm: 'dbx.table.removeSortsConfirm',
  },
};

export function DatabaseViewActionDialog({ mode, label, onConfirm, onClose }: Props) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [name, setName] = useState(label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deletion = mode === 'rename' ? undefined : destructiveActions[mode];
  const title = t(deletion?.title ?? 'dbx.viewMenu.rename', { name: label });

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
    if (submitting.current || (!deletion && !name.trim())) return;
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
        {deletion ? (
          deletion.description && <p>{t(deletion.description, { name: label })}</p>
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
        <button type="button" autoFocus={!!deletion} disabled={busy} onClick={onClose}>
          {t(mode === 'removeSorts' ? 'dbx.table.keepSorts' : 'dbx.cancel')}
        </button>
        <button
          type="button"
          className={deletion && mode !== 'removeSorts' ? 'qdb-danger' : 'qdb-primary'}
          disabled={busy || (!deletion && !name.trim())}
          onClick={() => void submit()}
        >
          {t(deletion?.confirm ?? 'dbx.save')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
