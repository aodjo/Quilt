import { useState, useEffect, useRef, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { BLOCK_TYPES } from './ContextMenu';
import { AiPromptInput } from './AiPromptInput';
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
  // AI items
  'AI로 이어 쓰기': ['ai', 'continue', '이어', '이어쓰기'],
  'AI로 무엇이든 작성': ['ai', 'write', '작성', '무엇'],
  'AI 요약 추가': ['ai', 'summary', 'summarize', '요약'],
  'AI 액션 아이템': ['ai', 'action', 'todo', '액션', '할일'],
  'AI 아이디어 브레인스토밍': ['ai', 'brainstorm', 'idea', '아이디어', '브레인'],
  'AI 표 만들기': ['ai', 'table', '표'],
  'AI 플로우차트': ['ai', 'flow', 'flowchart', '플로우', '플로우차트'],
};

const AI_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
    <path d="M12 2L9.5 9.5 2 12l7.5 2.5L12 22l2.5-7.5L22 12l-7.5-2.5L12 2z" strokeLinejoin="round"/>
  </svg>
);

interface SlashItem {
  type: BlockType;
  label: string;
  props?: Partial<BlockProps>;
  icon: React.ReactNode;
  aiAction?: string;
  separator?: boolean;
}

const AI_ITEMS: SlashItem[] = [
  { type: 'paragraph', label: 'AI로 이어 쓰기', icon: AI_ICON, aiAction: 'continue', separator: true },
  { type: 'paragraph', label: 'AI로 무엇이든 작성', icon: AI_ICON, aiAction: 'write' },
  { type: 'paragraph', label: 'AI 요약 추가', icon: AI_ICON, aiAction: 'summarize' },
  { type: 'paragraph', label: 'AI 액션 아이템', icon: AI_ICON, aiAction: 'action-items' },
  { type: 'paragraph', label: 'AI 아이디어 브레인스토밍', icon: AI_ICON, aiAction: 'brainstorm' },
  { type: 'paragraph', label: 'AI 표 만들기', icon: AI_ICON, aiAction: 'table' },
  { type: 'paragraph', label: 'AI 플로우차트', icon: AI_ICON, aiAction: 'flowchart' },
];

const ALL_ITEMS: SlashItem[] = [...BLOCK_TYPES, ...AI_ITEMS];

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
  const [aiAction, setAiAction] = useState<{ action: string; blockId: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const filteredItems = slashMenu
    ? ALL_ITEMS.filter(item => matchesFilter(item.label, slashMenu.filter))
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

  const selectItem = useCallback((item: SlashItem) => {
    if (!slashMenu) return;

    // Clear the slash text
    dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: slashMenu.blockId, content: [] });

    if (item.aiAction) {
      // Trigger AI inline action
      setAiAction({ action: item.aiAction, blockId: slashMenu.blockId });
      closeSlashMenu();
      return;
    }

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

  // Render AI prompt input
  if (aiAction) {
    return (
      <AiPromptInput
        blockId={aiAction.blockId}
        action={aiAction.action}
        onClose={() => setAiAction(null)}
      />
    );
  }

  if (!slashMenu || filteredItems.length === 0) return null;

  return (
    <div
      ref={menuRef}
      className="quilt-slash-menu"
      style={{ top: slashMenu.y, left: slashMenu.x }}
    >
      {filteredItems.map((item, i) => (
        <div key={item.label}>
          {item.separator && i > 0 && <div className="quilt-slash-separator" />}
          <div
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
        </div>
      ))}
    </div>
  );
}
