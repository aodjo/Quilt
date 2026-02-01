import { useState, useEffect, useRef } from 'react';
import { useEditorContext } from './EditorContext';
import type { BlockType, BlockProps } from './types';

// ── Color constants ──
const TEXT_COLORS = [
  { value: 'default', label: '기본 텍스트' },
  { value: 'gray', label: '회색 텍스트' },
  { value: 'brown', label: '갈색 텍스트' },
  { value: 'orange', label: '주황색 텍스트' },
  { value: 'yellow', label: '노란색 텍스트' },
  { value: 'green', label: '초록색 텍스트' },
  { value: 'blue', label: '파란색 텍스트' },
  { value: 'purple', label: '보라색 텍스트' },
  { value: 'pink', label: '분홍색 텍스트' },
  { value: 'red', label: '빨간색 텍스트' },
];

const BG_COLORS = [
  { value: 'default', label: '기본 배경' },
  { value: 'gray', label: '회색 배경' },
  { value: 'brown', label: '갈색 배경' },
  { value: 'orange', label: '주황색 배경' },
  { value: 'yellow', label: '노란색 배경' },
  { value: 'green', label: '초록색 배경' },
  { value: 'blue', label: '파란색 배경' },
  { value: 'purple', label: '보라색 배경' },
  { value: 'pink', label: '분홍색 배경' },
];

export const COLOR_MAP: Record<string, string> = {
  default: 'currentColor',
  gray: '#9b9a97',
  brown: '#64473a',
  orange: '#d9730d',
  yellow: '#dfab01',
  green: '#0f7b6c',
  blue: '#0b6e99',
  purple: '#6940a5',
  pink: '#ad1a72',
  red: '#e03e3e',
};

export const BG_COLOR_MAP: Record<string, string> = {
  default: 'transparent',
  gray: '#ebeced',
  brown: '#e9e5e3',
  orange: '#faebdd',
  yellow: '#fbf3db',
  green: '#ddedea',
  blue: '#ddebf1',
  purple: '#eae4f2',
  pink: '#f4dfeb',
};

const BLOCK_TYPES: { type: BlockType; label: string; props?: Partial<BlockProps>; icon: React.ReactNode }[] = [
  { type: 'paragraph', label: '텍스트', icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 3h10M3 6.5h7M3 10h9M3 13.5h5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg> },
  { type: 'heading', label: '제목1', props: { level: 1 }, icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><path d="M2 3v10M6.5 3v10M2 8h4.5" strokeWidth="1.5"/><path d="M10.5 6v7M9.5 7l1-1" strokeWidth="1.3"/></svg> },
  { type: 'heading', label: '제목2', props: { level: 2 }, icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><path d="M2 3v10M6.5 3v10M2 8h4.5" strokeWidth="1.5"/><path d="M9 7.5c0-1 .5-2 1.5-2s1.5 1 1.5 2c0 .8-3 2-3 3.5h3" strokeWidth="1.2" fill="none"/></svg> },
  { type: 'heading', label: '제목3', props: { level: 3 }, icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><path d="M2 3v10M6.5 3v10M2 8h4.5" strokeWidth="1.5"/><path d="M9 6h3l-1.5 2.5c.8 0 2 .3 2 1.5 0 1-1 2-2.5 2-.8 0-1.5-.5-1.5-1" strokeWidth="1.2" fill="none"/></svg> },
  { type: 'bulletListItem', label: '글머리 기호 목록', icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="3.5" cy="4.5" r="1.5" fill="currentColor"/><path d="M7 4.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/><circle cx="3.5" cy="8.5" r="1.5" fill="currentColor"/><path d="M7 8.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/><circle cx="3.5" cy="12.5" r="1.5" fill="currentColor"/><path d="M7 12.5h6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg> },
  { type: 'numberedListItem', label: '번호 매기기 목록', icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 2v4M2.5 3l1-1" strokeWidth="1.1"/><path d="M7 4h6" strokeWidth="1.25"/><path d="M2 10c0-.8.5-1.3 1.2-1.3.8 0 1.3.5 1.3 1.1 0 .7-2.5 1.5-2.5 2.7h2.5" strokeWidth="1" fill="none"/><path d="M7 10.5h6" strokeWidth="1.25"/></svg> },
  { type: 'checkListItem', label: '할 일 목록', icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2" y="3" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.25"/><path d="M3.5 5.5l1 1 2-2" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round"/><path d="M9 5.5h5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/><rect x="2" y="9" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.25"/><path d="M9 11.5h5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg> },
  { type: 'codeBlock', label: '코드', icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M5.5 4L2.5 8l3 4M10.5 4l3 4-3 4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/></svg> },
  { type: 'quote', label: '인용', icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 3v10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/><path d="M7 5h6M7 8h5M7 11h4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg> },
];

export function ContextMenu() {
  const { dispatch, contextMenu: menu, closeContextMenu: onClose } = useEditorContext();
  const [sub, setSub] = useState<'turnInto' | 'colors' | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menu, onClose]);

  useEffect(() => {
    setSub(null);
  }, [menu]);

  if (!menu) return null;

  const { blockId, x, y } = menu;

  const handleTurnInto = (type: BlockType, props?: Partial<BlockProps>) => {
    dispatch({ type: 'TURN_INTO', id: blockId, blockType: type, props });
    onClose();
  };

  const handleTextColor = (color: string) => {
    dispatch({ type: 'UPDATE_BLOCK_PROPS', id: blockId, props: { textColor: color as any } });
    onClose();
  };

  const handleBgColor = (color: string) => {
    dispatch({ type: 'UPDATE_BLOCK_PROPS', id: blockId, props: { backgroundColor: color as any } });
    onClose();
  };

  const handleDuplicate = () => {
    dispatch({ type: 'DUPLICATE_BLOCK', id: blockId });
    onClose();
  };

  const handleDelete = () => {
    dispatch({ type: 'DELETE_BLOCK', id: blockId });
    onClose();
  };

  return (
    <div ref={menuRef} className="quilt-context-menu" style={{ top: y, left: x }}>
      {/* Turn Into */}
      <div
        className="quilt-menu-item has-sub"
        onMouseEnter={() => setSub('turnInto')}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M12.5 5.5H5M12.5 5.5L10 3M12.5 5.5L10 8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
          <path d="M3.5 10.5H11M3.5 10.5L6 8M3.5 10.5L6 13" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        <span>전환</span>
        <span className="quilt-menu-arrow">›</span>
      </div>

      {/* Colors */}
      <div
        className="quilt-menu-item has-sub"
        onMouseEnter={() => setSub('colors')}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.25"/>
          <path d="M8 2.5v11M2.5 8h11" stroke="currentColor" strokeWidth="1.25"/>
        </svg>
        <span>색</span>
        <span className="quilt-menu-arrow">›</span>
      </div>

      <div className="quilt-menu-divider" />

      {/* Duplicate */}
      <div className="quilt-menu-item" onClick={handleDuplicate} onMouseEnter={() => setSub(null)}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <rect x="5" y="5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.25"/>
          <path d="M11 3H4.5A1.5 1.5 0 003 4.5V11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
        </svg>
        <span>복제</span>
      </div>

      {/* Delete */}
      <div className="quilt-menu-item danger" onClick={handleDelete} onMouseEnter={() => setSub(null)}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M2.5 4.5h11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
          <path d="M6.5 2.5h3a1 1 0 011 1v1h-5v-1a1 1 0 011-1z" stroke="currentColor" strokeWidth="1.25"/>
          <path d="M4 4.5l.5 8.5a1 1 0 001 1h5a1 1 0 001-1l.5-8.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
          <path d="M6.5 7v4M9.5 7v4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
        </svg>
        <span>삭제</span>
      </div>

      {/* Submenu: Turn Into */}
      {sub === 'turnInto' && (
        <div className="quilt-submenu" style={{ top: 0 }}>
          {BLOCK_TYPES.map((item) => (
            <div
              key={item.label}
              className="quilt-menu-item"
              onClick={() => handleTurnInto(item.type, item.props)}
            >
              {item.icon}
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      )}

      {/* Submenu: Colors */}
      {sub === 'colors' && (
        <div className="quilt-submenu quilt-color-submenu" style={{ top: 0 }}>
          <div className="quilt-menu-section-label">텍스트 색상</div>
          {TEXT_COLORS.map((c) => (
            <div key={'t-' + c.value} className="quilt-menu-item" onClick={() => handleTextColor(c.value)}>
              <span className="quilt-color-swatch" style={{ color: COLOR_MAP[c.value] }}>A</span>
              <span>{c.label}</span>
            </div>
          ))}
          <div className="quilt-menu-section-label" style={{ marginTop: 4 }}>배경 색상</div>
          {BG_COLORS.map((c) => (
            <div key={'b-' + c.value} className="quilt-menu-item" onClick={() => handleBgColor(c.value)}>
              <span className="quilt-color-swatch-bg" style={{ background: BG_COLOR_MAP[c.value], border: c.value === 'default' ? '1px solid var(--border-color, #ddd)' : 'none' }} />
              <span>{c.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export { BLOCK_TYPES };
