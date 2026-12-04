import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function WorkspaceAdminDialog({ kind, title, busy = false, onClose, children, actions }: {
  kind: 'permissions' | 'original' | 'private' | 'delete' | 'retention' | 'manage';
  title: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);

  return createPortal(
    <dialog ref={dialog} className="database-page-action-dialog workspace-admin-dialog" aria-labelledby={titleId}
      aria-busy={busy || undefined} data-workspace-content-dialog={kind === 'retention' ? undefined : kind}
      data-workspace-retention-confirm={kind === 'retention' ? '' : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      onClick={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}>
      <h2 id={titleId}>{title}</h2>
      {children}
      <footer>{actions}</footer>
    </dialog>,
    document.body,
  );
}
