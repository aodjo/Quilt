import { useEffect, useRef } from 'react';
import type { TreeNode } from '../lib/api';

interface Props {
  x: number;
  y: number;
  item: TreeNode;
  onClose: () => void;
  onNewPage: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function ContextMenu({ x, y, item, onClose, onNewPage, onRename, onDelete }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onClose]);

  return (
    <div ref={ref} className="context-menu" style={{ top: y, left: x }}>
      <button onClick={onNewPage}>하위 페이지 추가</button>
      <div className="context-divider" />
      <button onClick={onRename}>이름 변경</button>
      <button className="danger" onClick={onDelete}>삭제</button>
    </div>
  );
}
