import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';

/* ── Overlay ── */
interface ModalProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}

export function Modal({ open, onClose, children }: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog:modal')) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

/* ── Input Modal (prompt 대체) ── */
interface InputModalProps {
  open: boolean;
  title: string;
  placeholder?: string;
  defaultValue?: string;
  maxLength?: number;
  onConfirm: (value: string) => void;
  onClose: () => void;
}

export function InputModal({
  open,
  title,
  placeholder,
  defaultValue = '',
  maxLength,
  onConfirm,
  onClose,
}: InputModalProps) {
  const { t } = useI18n();
  const [value, setValue] = useState(defaultValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setValue(defaultValue);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open, defaultValue]);

  const submit = () => {
    const v = value.trim();
    if (v) {
      onConfirm(v);
      onClose();
    }
  };

  return (
    <Modal open={open} onClose={onClose}>
      <div className="modal-title">{title}</div>
      <input
        ref={inputRef}
        className="modal-input"
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit();
        }}
      />
      <div className="modal-actions">
        <button className="modal-btn" onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button className="modal-btn primary" onClick={submit}>
          {t('common.confirm')}
        </button>
      </div>
    </Modal>
  );
}

/* ── Confirm Modal (confirm 대체) ── */
interface ConfirmModalProps {
  open: boolean;
  title: string;
  message: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmModal({
  open,
  title,
  message,
  danger,
  onConfirm,
  onClose,
}: ConfirmModalProps) {
  const { t } = useI18n();

  return (
    <Modal open={open} onClose={onClose}>
      <div className="modal-title">{title}</div>
      <div className="modal-message">{message}</div>
      <div className="modal-actions">
        <button className="modal-btn" onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button
          className={`modal-btn ${danger ? 'danger' : 'primary'}`}
          onClick={() => {
            onConfirm();
            onClose();
          }}
        >
          {t('common.confirm')}
        </button>
      </div>
    </Modal>
  );
}
