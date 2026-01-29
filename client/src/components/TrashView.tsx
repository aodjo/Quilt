import { useState, useEffect } from 'react';
import * as api from '../lib/api';
import type { TrashItem } from '../lib/api';

interface Props {
  onRestored: () => void;
}

export function TrashView({ onRestored }: Props) {
  const [items, setItems] = useState<TrashItem[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    try {
      const data = await api.fetchTrash();
      setItems(data.items);
    } catch (e) {
      console.error('Failed to load trash', e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { refresh(); }, []);

  const restore = async (trashId: string) => {
    await api.restoreTrash(trashId);
    setItems(prev => prev.filter(i => i.trashId !== trashId));
    onRestored();
  };

  const permanentDelete = async (trashId: string) => {
    await api.permanentDeleteTrash(trashId);
    setItems(prev => prev.filter(i => i.trashId !== trashId));
  };

  const emptyAll = async () => {
    await api.emptyTrash();
    setItems([]);
  };

  if (loading) return <div className="page"><div className="loading">로딩 중...</div></div>;

  return (
    <div className="page">
      <h1 className="page-title">휴지통</h1>
      <hr className="page-divider" />
      {items.length > 0 && (
        <div className="trash-toolbar">
          <button className="trash-empty-btn" onClick={emptyAll}>휴지통 비우기</button>
        </div>
      )}
      {items.length === 0 ? (
        <div className="empty">휴지통이 비어있습니다.</div>
      ) : (
        <div className="trash-list">
          {items.map(item => (
            <div key={item.trashId} className="trash-item">
              <span className="trash-item-icon">
                {item.icon || (item.type === 'database' ? '\ud83d\uddc2\ufe0f' : '\ud83d\udcc4')}
              </span>
              <div className="trash-item-info">
                <div className="trash-item-path">{item.title}</div>
                <div className="trash-item-date">{new Date(item.deletedAt).toLocaleString('ko-KR')}</div>
              </div>
              <button className="trash-item-btn" onClick={() => restore(item.trashId)}>복구</button>
              <button className="trash-item-btn danger" onClick={() => permanentDelete(item.trashId)}>영구 삭제</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
