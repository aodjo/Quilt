import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { File, Table2, X } from 'lucide-react';
import { useI18n } from '../i18n';
import './page-creation.css';

export interface CreationAnchor {
  left: number;
  bottom: number;
}
interface Props {
  location: string;
  row?: boolean;
  anchor?: CreationAnchor;
  creating: boolean;
  error: string;
  onCreate: (type: 'doc' | 'database') => Promise<unknown>;
  onClose: () => void;
}
export function PageCreationMenu({
  location,
  row = false,
  anchor,
  creating,
  error,
  onCreate,
  onClose,
}: Props) {
  const { t } = useI18n(),
    dialog = useRef<HTMLDialogElement>(null),
    origin = useRef(document.activeElement as HTMLElement | null);
  useEffect(() => {
    const element = dialog.current!,
      previous = origin.current;
    const position = () => {
      if (!anchor || innerWidth < 500) {
        element.style.left = '';
        element.style.top = '';
        element.style.margin = 'auto';
        return;
      }
      element.style.margin = '0';
      element.style.left = `${Math.max(8, Math.min(innerWidth - element.offsetWidth - 8, anchor.left))}px`;
      element.style.top = `${Math.max(8, Math.min(innerHeight - element.offsetHeight - 8, anchor.bottom + 6))}px`;
    };
    element.showModal();
    element.querySelector<HTMLElement>('.page-creation-options button')?.focus();
    position();
    window.addEventListener('resize', position);
    return () => {
      element.close();
      window.removeEventListener('resize', position);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [anchor]);
  const choose = (type: 'doc' | 'database') => {
    if (!creating)
      void onCreate(type)
        .then((result) => {
          if (result) onClose();
        })
        .catch(() => {});
  };
  return createPortal(
    <dialog
      ref={dialog}
      className="page-creation-menu"
      aria-label={t('creation.title')}
      aria-busy={creating}
      onCancel={(event) => {
        event.preventDefault();
        if (!creating) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !creating) onClose();
      }}
    >
      <header>
        <div>
          <strong>{t('creation.title')}</strong>
          <span>{t('creation.location', { location })}</span>
        </div>
        <button
          type="button"
          disabled={creating}
          aria-label={t('creation.close')}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>
      <div className="page-creation-options">
        <button type="button" autoFocus disabled={creating} onClick={() => choose('doc')}>
          <File size={20} />
          <span>
            <strong>{t(row ? 'creation.row' : 'creation.page')}</strong>
            <small>{t(row ? 'creation.rowDescription' : 'creation.pageDescription')}</small>
          </span>
        </button>
        {!row && (
          <button type="button" disabled={creating} onClick={() => choose('database')}>
            <Table2 size={20} />
            <span>
              <strong>{t('creation.database')}</strong>
              <small>{t('creation.databaseDescription')}</small>
            </span>
          </button>
        )}
      </div>
      {creating && <p role="status">{t('creation.creating')}</p>}
      {error && (
        <p className="page-creation-error" role="alert">
          {error}
        </p>
      )}
    </dialog>,
    document.body,
  );
}
