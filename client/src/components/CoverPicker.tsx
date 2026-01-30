import { useState } from 'react';

const GRADIENTS = [
  { id: 'gradient-1', value: 'linear-gradient(135deg, #fdfcfb 0%, #e2d1c3 100%)' },
  { id: 'gradient-2', value: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)' },
  { id: 'gradient-3', value: 'linear-gradient(135deg, #f093fb 0%, #f5576c 100%)' },
  { id: 'gradient-4', value: 'linear-gradient(135deg, #4facfe 0%, #00f2fe 100%)' },
  { id: 'gradient-5', value: 'linear-gradient(135deg, #43e97b 0%, #38f9d7 100%)' },
  { id: 'gradient-6', value: 'linear-gradient(135deg, #fa709a 0%, #fee140 100%)' },
  { id: 'gradient-7', value: 'linear-gradient(135deg, #a18cd1 0%, #fbc2eb 100%)' },
  { id: 'gradient-8', value: 'linear-gradient(135deg, #ffecd2 0%, #fcb69f 100%)' },
];

const SOLIDS = [
  { id: 'solid-1', value: '#f7f6f3' },
  { id: 'solid-2', value: '#eee8dc' },
  { id: 'solid-3', value: '#e8deee' },
  { id: 'solid-4', value: '#d8e8ee' },
  { id: 'solid-5', value: '#daeeda' },
  { id: 'solid-6', value: '#fde2e2' },
  { id: 'solid-7', value: '#37352f' },
  { id: 'solid-8', value: '#2383e2' },
];

type Tab = 'gradient' | 'solid' | 'image';

interface Props {
  current?: string;
  onSelect: (cover: string) => void;
  onRemove: () => void;
  onClose: () => void;
}

export function CoverPicker({ current, onSelect, onRemove, onClose }: Props) {
  const isCurrentImage = current?.startsWith('image:');
  const [tab, setTab] = useState<Tab>(isCurrentImage ? 'image' : 'gradient');
  const [imageUrl, setImageUrl] = useState('');

  const handleImageSubmit = () => {
    const url = imageUrl.trim();
    if (!url) return;
    onSelect(`image:50:${url}`);
    onClose();
  };

  return (
    <div className="cover-picker" onClick={e => e.stopPropagation()}>
      <div className="cover-picker-header">
        <span>커버 선택</span>
        {current && (
          <button className="cover-picker-remove" onClick={() => { onRemove(); onClose(); }}>
            커버 제거
          </button>
        )}
      </div>

      <div className="cover-picker-tabs">
        <button className={`cover-tab ${tab === 'gradient' ? 'active' : ''}`} onClick={() => setTab('gradient')}>
          그라디언트
        </button>
        <button className={`cover-tab ${tab === 'solid' ? 'active' : ''}`} onClick={() => setTab('solid')}>
          단색
        </button>
        <button className={`cover-tab ${tab === 'image' ? 'active' : ''}`} onClick={() => setTab('image')}>
          이미지
        </button>
      </div>

      {tab === 'gradient' && (
        <div className="cover-picker-grid">
          {GRADIENTS.map(c => (
            <button
              key={c.id}
              className={`cover-option ${current === c.value ? 'selected' : ''}`}
              style={{ background: c.value }}
              onClick={() => { onSelect(c.value); onClose(); }}
            />
          ))}
        </div>
      )}

      {tab === 'solid' && (
        <div className="cover-picker-grid">
          {SOLIDS.map(c => (
            <button
              key={c.id}
              className={`cover-option ${current === c.value ? 'selected' : ''}`}
              style={{ background: c.value }}
              onClick={() => { onSelect(c.value); onClose(); }}
            />
          ))}
        </div>
      )}

      {tab === 'image' && (
        <div className="cover-image-section">
          <div className="cover-image-input-row">
            <input
              type="text"
              className="cover-image-input"
              placeholder="이미지 URL을 입력하세요..."
              value={imageUrl}
              onChange={e => setImageUrl(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleImageSubmit()}
              autoFocus
            />
            <button className="cover-image-submit" onClick={handleImageSubmit} disabled={!imageUrl.trim()}>
              적용
            </button>
          </div>
          {imageUrl.trim() && (
            <div className="cover-image-preview">
              <img
                src={imageUrl.trim()}
                alt="미리보기"
                onError={e => { (e.target as HTMLImageElement).style.display = 'none'; }}
                onLoad={e => { (e.target as HTMLImageElement).style.display = 'block'; }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
