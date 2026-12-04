import { useEffect, useRef } from 'react';
import type { TreeNode } from '../lib/api';
import { useI18n } from '../i18n';

interface Props {
  x: number;
  y: number;
  item: TreeNode;
  onClose: () => void;
  onNewPage: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function ContextMenu({ x, y, onClose, onNewPage, onRename, onDelete }: Props) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', escape);
    };
  }, [onClose]);

  return (
    <div ref={ref} className="context-menu" style={{ top: y, left: x }}>
      <button onClick={onNewPage}>{t('context.newSubPage')}</button>
      <div className="context-divider" />
      <button onClick={onRename}>{t('context.rename')}</button>
      <button className="danger" onClick={onDelete}>
        {t('context.delete')}
      </button>
    </div>
  );
}
