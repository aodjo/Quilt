/**
 * SlashMenu - Command palette triggered by typing "/" in a block.
 *
 * Displays a filterable list of block types and AI actions.
 * Supports keyboard navigation and fuzzy search with Korean aliases.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { BLOCK_TYPES } from './ContextMenu';
import { AiPromptInput } from './AiPromptInput';
import type { BlockType, BlockProps } from './types';
import { Sparkles } from 'lucide-react';

/** Search aliases mapping Korean labels to searchable terms. */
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
  '수식': ['math', 'latex', 'equation', '수', '수식', 'katex'],
  'URL 임베드': ['url', 'embed', 'link', 'bookmark', '임베드', '링크', '북마크'],
  // AI items
  'AI로 이어 쓰기': ['ai', 'continue', '이어', '이어쓰기'],
  'AI로 무엇이든 작성': ['ai', 'write', '작성', '무엇'],
  'AI 요약 추가': ['ai', 'summary', 'summarize', '요약'],
  'AI 액션 아이템': ['ai', 'action', 'todo', '액션', '할일'],
  'AI 아이디어 브레인스토밍': ['ai', 'brainstorm', 'idea', '아이디어', '브레인'],
  'AI 표 만들기': ['ai', 'table', '표'],
  'AI 플로우차트': ['ai', 'flow', 'flowchart', '플로우', '플로우차트'],
};

const AI_ICON = <Sparkles size={18} strokeWidth={1.75} />;

/**
 * Item definition for the slash menu.
 *
 * @property type - Block type to convert to
 * @property label - Display label for the menu item
 * @property props - Optional block props to apply
 * @property icon - Icon to display next to the label
 * @property aiAction - Optional AI action identifier
 */
interface SlashItem {
  type: BlockType;
  label: string;
  props?: Partial<BlockProps>;
  icon: React.ReactNode;
  aiAction?: string;
}

/** Available AI action items for the AI mode menu. */
const AI_ITEMS: SlashItem[] = [
  { type: 'paragraph', label: 'AI로 이어 쓰기', icon: AI_ICON, aiAction: 'continue' },
  { type: 'paragraph', label: 'AI로 무엇이든 작성', icon: AI_ICON, aiAction: 'write' },
  { type: 'paragraph', label: 'AI 요약 추가', icon: AI_ICON, aiAction: 'summarize' },
  { type: 'paragraph', label: 'AI 액션 아이템', icon: AI_ICON, aiAction: 'action-items' },
  { type: 'paragraph', label: 'AI 아이디어 브레인스토밍', icon: AI_ICON, aiAction: 'brainstorm' },
  { type: 'paragraph', label: 'AI 표 만들기', icon: AI_ICON, aiAction: 'table' },
  { type: 'paragraph', label: 'AI 플로우차트', icon: AI_ICON, aiAction: 'flowchart' },
];

/**
 * Checks if a menu item matches the filter text.
 *
 * Matches against the label directly or any of its search aliases.
 *
 * @param label - Item label to check
 * @param filter - User-entered filter text
 * @returns True if the item matches the filter
 */
function matchesFilter(label: string, filter: string): boolean {
  if (!filter) return true;
  const lower = filter.toLowerCase();
  if (label.toLowerCase().includes(lower)) return true;
  const aliases = SEARCH_ALIASES[label] || [];
  return aliases.some(a => a.includes(lower));
}

/**
 * Renders the slash command menu.
 *
 * Shows block types in 'blocks' mode or AI actions in 'ai' mode.
 * Filters items based on text typed after the slash.
 * Supports keyboard navigation (arrows, enter, escape).
 *
 * @returns Menu overlay or null when closed
 */
export function SlashMenu() {
  const { dispatch, slashMenu, closeSlashMenu } = useEditorContext();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [aiAction, setAiAction] = useState<{ action: string; blockId: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const items: SlashItem[] = slashMenu?.mode === 'ai' ? AI_ITEMS : BLOCK_TYPES;
  const filteredItems = slashMenu
    ? items.filter(item => matchesFilter(item.label, slashMenu.filter))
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

  // Close on scroll (but not when scrolling inside the menu itself)
  useEffect(() => {
    if (!slashMenu) return;
    const handler = (e: Event) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      closeSlashMenu();
    };
    window.addEventListener('scroll', handler, true);
    return () => window.removeEventListener('scroll', handler, true);
  }, [slashMenu, closeSlashMenu]);

  // Keyboard navigation
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (!slashMenu) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      setSelectedIndex(prev => Math.min(prev + 1, filteredItems.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setSelectedIndex(prev => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter' && filteredItems.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      selectItem(filteredItems[selectedIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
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

  // Clamp position to keep menu inside viewport
  const menuWidth = 220;
  const menuHeight = Math.min(filteredItems.length * 36 + 8, 320);
  let top = slashMenu.y;
  let left = slashMenu.x;

  if (top + menuHeight > window.innerHeight) {
    // Position above the trigger instead
    const blockEl = document.querySelector(`[data-block-id="${slashMenu.blockId}"]`) as HTMLElement;
    if (blockEl) {
      top = blockEl.getBoundingClientRect().top - menuHeight - 4;
    } else {
      top = window.innerHeight - menuHeight - 8;
    }
  }
  if (left + menuWidth > window.innerWidth) {
    left = window.innerWidth - menuWidth - 8;
  }
  if (top < 0) top = 8;
  if (left < 0) left = 8;

  return (
    <div
      ref={menuRef}
      className="quilt-slash-menu"
      style={{ top, left }}
    >
      {filteredItems.map((item, i) => (
        <div key={item.label}>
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
