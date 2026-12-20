import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';

export function SidebarSettingsDialog({ title, busy, onClose, onSubmit, action, children }: {
  title: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => void;
  action: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return createPortal(<dialog ref={dialog} className="sidebar-settings-dialog" aria-label={title}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={(event) => { event.preventDefault(); if (!busy) onSubmit(); }}>
      <h2>{title}</h2>
      {children}
      <div className="modal-actions">
        <button type="button" className="modal-btn" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        {action}
      </div>
    </form>
  </dialog>, document.body);
}
