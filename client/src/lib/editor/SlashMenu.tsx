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
import { contentToText } from './InlineContent';
import { Sparkles } from 'lucide-react';
import { useI18n } from '../../i18n';

/** Search aliases mapping labels to searchable terms. */
const SEARCH_ALIASES: Record<string, string[]> = {
  'block.paragraph': ['text', 'paragraph', 'p', '텍스트', '텍', '텍스'],
  'block.heading1': ['h1', 'heading1', 'heading 1', '제목1', '제목', '제'],
  'block.heading2': ['h2', 'heading2', 'heading 2', '제목2', '제목', '제'],
  'block.heading3': ['h3', 'heading3', 'heading 3', '제목3', '제목', '제'],
  'block.bulletListItem': ['bullet', 'bulleted', 'list', 'ul', '글머리', '목록', '글'],
  'block.numberedListItem': ['number', 'numbered', 'ordered', 'ol', '번호', '목록', '번'],
  'block.checkListItem': ['todo', 'check', 'checkbox', 'task', '할일', '할', '체크'],
  'block.codeBlock': ['code', 'codeblock', '코드', '코'],
  'block.quote': ['quote', 'blockquote', '인용', '인'],
  'block.mathBlock': ['math', 'latex', 'equation', '수식', '수', 'katex'],
  'block.urlEmbed': ['url', 'embed', 'link', 'bookmark', '임베드', '링크', '북마크'],
  // AI items
  'slash.ai.continue': ['ai', 'continue', '이어', '이어쓰기'],
  'slash.ai.write': ['ai', 'write', '작성', '무엇'],
  'slash.ai.summarize': ['ai', 'summary', 'summarize', '요약'],
  'slash.ai.actionItems': ['ai', 'action', 'todo', '액션', '할일'],
  'slash.ai.brainstorm': ['ai', 'brainstorm', 'idea', '아이디어', '브레인'],
  'slash.ai.table': ['ai', 'table', '표'],
  'slash.ai.flowchart': ['ai', 'flow', 'flowchart', '플로우', '플로우차트'],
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
  labelKey: string;
  searchAliasKey: string;
  props?: Partial<BlockProps>;
  icon: React.ReactNode;
  aiAction?: string;
}

/** Available AI action items for the AI mode menu. */
const AI_ITEMS: SlashItem[] = [
  { type: 'paragraph', labelKey: 'slash.ai.continue', searchAliasKey: 'slash.ai.continue', icon: AI_ICON, aiAction: 'continue' },
  { type: 'paragraph', labelKey: 'slash.ai.write', searchAliasKey: 'slash.ai.write', icon: AI_ICON, aiAction: 'write' },
  { type: 'paragraph', labelKey: 'slash.ai.summarize', searchAliasKey: 'slash.ai.summarize', icon: AI_ICON, aiAction: 'summarize' },
  { type: 'paragraph', labelKey: 'slash.ai.actionItems', searchAliasKey: 'slash.ai.actionItems', icon: AI_ICON, aiAction: 'action-items' },
  { type: 'paragraph', labelKey: 'slash.ai.brainstorm', searchAliasKey: 'slash.ai.brainstorm', icon: AI_ICON, aiAction: 'brainstorm' },
  { type: 'paragraph', labelKey: 'slash.ai.table', searchAliasKey: 'slash.ai.table', icon: AI_ICON, aiAction: 'table' },
  { type: 'paragraph', labelKey: 'slash.ai.flowchart', searchAliasKey: 'slash.ai.flowchart', icon: AI_ICON, aiAction: 'flowchart' },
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
function matchesFilter(label: string, aliasKey: string, filter: string): boolean {
  if (!filter) return true;
  const lower = filter.toLowerCase();
  if (label.toLowerCase().includes(lower)) return true;
  const aliases = SEARCH_ALIASES[aliasKey] || [];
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
  const { t } = useI18n();
  const { state, dispatch, slashMenu, closeSlashMenu } = useEditorContext();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [aiAction, setAiAction] = useState<{ action: string; blockId: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const blockItems: SlashItem[] = BLOCK_TYPES.map(item => ({ ...item, searchAliasKey: item.labelKey }));
  const items: SlashItem[] = slashMenu?.mode === 'ai' ? AI_ITEMS : blockItems;
  const filteredItems = slashMenu
    ? items.filter(item => matchesFilter(t(item.labelKey), item.searchAliasKey, slashMenu.filter))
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

    const block = state.blocks.find((entry) => entry.id === slashMenu.blockId);
    const blockText = block ? contentToText(block.content) : '';
    const isTemporarySlashInput =
      blockText === '' ||
      blockText === '/' ||
      blockText === ' ' ||
      blockText === slashMenu.filter;

    if (isTemporarySlashInput) {
      dispatch({ type: 'UPDATE_BLOCK_CONTENT', id: slashMenu.blockId, content: [] });
    }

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
  }, [slashMenu, state.blocks, dispatch, closeSlashMenu]);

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
        <div key={`${item.searchAliasKey}-${i}`}>
          <div
            className={`quilt-slash-item ${i === selectedIndex ? 'selected' : ''}`}
            onMouseEnter={() => setSelectedIndex(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              selectItem(item);
            }}
          >
            <div className="quilt-slash-icon">{item.icon}</div>
            <span>{t(item.labelKey)}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
