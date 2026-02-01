import { useState, useEffect, useRef } from 'react';
import { useEditorContext } from './EditorContext';
import type { BlockType, BlockProps } from './types';
import { Type, Heading1, Heading2, Heading3, List, ListOrdered, ListChecks, Code, TextQuote } from 'lucide-react';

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

const ICON_PROPS = { size: 18, strokeWidth: 1.75 } as const;

const BLOCK_TYPES: { type: BlockType; label: string; props?: Partial<BlockProps>; icon: React.ReactNode }[] = [
  { type: 'paragraph', label: '텍스트', icon: <Type {...ICON_PROPS} /> },
  { type: 'heading', label: '제목1', props: { level: 1 }, icon: <Heading1 {...ICON_PROPS} /> },
  { type: 'heading', label: '제목2', props: { level: 2 }, icon: <Heading2 {...ICON_PROPS} /> },
  { type: 'heading', label: '제목3', props: { level: 3 }, icon: <Heading3 {...ICON_PROPS} /> },
  { type: 'bulletListItem', label: '글머리 기호 목록', icon: <List {...ICON_PROPS} /> },
  { type: 'numberedListItem', label: '번호 매기기 목록', icon: <ListOrdered {...ICON_PROPS} /> },
  { type: 'checkListItem', label: '할 일 목록', icon: <ListChecks {...ICON_PROPS} /> },
  { type: 'codeBlock', label: '코드', icon: <Code {...ICON_PROPS} /> },
  { type: 'quote', label: '인용', icon: <TextQuote {...ICON_PROPS} /> },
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
