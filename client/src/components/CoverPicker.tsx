const COVERS = [
  // Gradients
  { id: 'gradient-1', type: 'gradient', value: 'linear-gradient(135deg, #fdfcfb 0%, #e2d1c3 100%)' },
  { id: 'gradient-2', type: 'gradient', value: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)' },
  { id: 'gradient-3', type: 'gradient', value: 'linear-gradient(135deg, #f093fb 0%, #f5576c 100%)' },
  { id: 'gradient-4', type: 'gradient', value: 'linear-gradient(135deg, #4facfe 0%, #00f2fe 100%)' },
  { id: 'gradient-5', type: 'gradient', value: 'linear-gradient(135deg, #43e97b 0%, #38f9d7 100%)' },
  { id: 'gradient-6', type: 'gradient', value: 'linear-gradient(135deg, #fa709a 0%, #fee140 100%)' },
  { id: 'gradient-7', type: 'gradient', value: 'linear-gradient(135deg, #a18cd1 0%, #fbc2eb 100%)' },
  { id: 'gradient-8', type: 'gradient', value: 'linear-gradient(135deg, #ffecd2 0%, #fcb69f 100%)' },
  // Solid colors
  { id: 'solid-1', type: 'solid', value: '#f7f6f3' },
  { id: 'solid-2', type: 'solid', value: '#eee8dc' },
  { id: 'solid-3', type: 'solid', value: '#e8deee' },
  { id: 'solid-4', type: 'solid', value: '#d8e8ee' },
  { id: 'solid-5', type: 'solid', value: '#daeeda' },
  { id: 'solid-6', type: 'solid', value: '#fde2e2' },
  { id: 'solid-7', type: 'solid', value: '#37352f' },
  { id: 'solid-8', type: 'solid', value: '#2383e2' },
];

interface Props {
  current?: string;
  onSelect: (cover: string) => void;
  onRemove: () => void;
  onClose: () => void;
}

export function CoverPicker({ current, onSelect, onRemove, onClose }: Props) {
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
      <div className="cover-picker-grid">
        {COVERS.map(c => (
          <button
            key={c.id}
            className={`cover-option ${current === c.value ? 'selected' : ''}`}
            style={{ background: c.value }}
            onClick={() => { onSelect(c.value); onClose(); }}
          />
        ))}
      </div>
    </div>
  );
}
