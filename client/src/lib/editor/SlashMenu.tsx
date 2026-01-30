import { useState, useEffect, useRef, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { BLOCK_TYPES } from './ContextMenu';
import type { BlockType, BlockProps } from './types';

// Search aliases for Korean input
const SEARCH_ALIASES: Record<string, string[]> = {
  '텍스트': ['text', 'paragraph', 'p', '텍', '텍스'],
  '제목1': ['h1', 'heading1', '제목', '제'],
  '제목2': ['h2', 'heading2', '제목', '제'],
  '제목3': ['h3', 'heading3', '제목', '제'],
  '글머리 기호 목록': ['bullet', 'list', 'ul', '글머리', '목록', '글'],
  '번호 매기기 목록': ['number', 'numbered', 'ol', '번호', '목록', '번'],
  '할 일 목록': ['todo', 'check', 'checkbox', '할일', '할', '체크'],
  '코드': ['code', 'codeblock', '코'],
  '인용': ['quote', 'blockquote', '인'],
};

function matchesFilter(label: string, filter: string): boolean {
  if (!filter) return true;
  const lower = filter.toLowerCase();
  if (label.toLowerCase().includes(lower)) return true;
  const aliases = SEARCH_ALIASES[label] || [];
  return aliases.some(a => a.includes(lower));
}

export function SlashMenu() {
  const { dispatch, slashMenu, closeSlashMenu } = useEditorContext();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);

  const filteredItems = slashMenu
    ? BLOCK_TYPES.filter(item => matchesFilter(item.label, slashMenu.filter))
    : [];

  // Reset selection when filter changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [slashMenu?.filter]);

  // Close on outside click
  useEffect(() => {
    if (!slashMenu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeSlashMenu();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [slashMenu, closeSlashMenu]);

  // Keyboard navigation
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (!slashMenu) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex(prev => Math.min(prev + 1, filteredItems.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex(prev => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter' && filteredItems.length > 0) {
      e.preventDefault();
      selectItem(filteredItems[selectedIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSlashMenu();
    }
  }, [slashMenu, filteredItems, selectedIndex, closeSlashMenu]);

  useEffect(() => {
    if (!slashMenu) return;
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [slashMenu, handleKeyDown]);

  const selectItem = useCallback((item: { type: BlockType; label: string; props?: Partial<BlockProps> }) => {
    if (!slashMenu) return;
    // Clear the slash text and convert block
    dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: slashMenu.blockId, content: [] });
    dispatch({ type: 'TURN_INTO', id: slashMenu.blockId, blockType: item.type, props: item.props });
    closeSlashMenu();
    // Focus the block
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-block-id="${slashMenu.blockId}"] [contenteditable]`) as HTMLElement;
      el?.focus();
    });
  }, [slashMenu, dispatch, closeSlashMenu]);

  // Scroll selected into view
  useEffect(() => {
    if (!menuRef.current) return;
    const selected = menuRef.current.querySelector('.quilt-slash-item.selected');
    selected?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  if (!slashMenu || filteredItems.length === 0) return null;

  return (
    <div
      ref={menuRef}
      className="quilt-slash-menu"
      style={{ top: slashMenu.y, left: slashMenu.x }}
    >
      {filteredItems.map((item, i) => (
        <div
          key={item.label}
          className={`quilt-slash-item ${i === selectedIndex ? 'selected' : ''}`}
          onMouseEnter={() => setSelectedIndex(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            selectItem(item);
          }}
        >
          <div className="quilt-slash-icon">{item.icon}</div>
          <span>{item.label}</span>
        </div>
      ))}
    </div>
  );
}
