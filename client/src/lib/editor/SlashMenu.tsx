/**
 * SlashMenu - Command palette triggered by typing "/" in a block.
 *
 * Displays a filterable list of block types and AI actions.
 * Supports keyboard navigation and fuzzy search with Korean aliases.
 */
import { useState, useEffect, useLayoutEffect, useRef, useCallback, useId } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { useEditorContext } from './EditorContext';
import type { SlashMenuState } from './EditorContext';
import { BLOCK_TYPES } from './ContextMenu';
import { AiPromptInput } from './AiPromptInput';
import type { BlockType, BlockProps, QuiltEditorProps } from './types';
import type { DatabaseBlockMode } from '../../../../worker/src/lib/database-block';
import { focusBlock, focusBlockNow } from './selection';
import { ClipboardList, Database, FileText, LayoutDashboard, Map as MapIcon, Newspaper, Sparkles, Table2 } from 'lucide-react';
import { useI18n } from '../../i18n';

/** Search aliases mapping labels to searchable terms. */
const SEARCH_ALIASES: Record<string, string[]> = {
  'block.page': ['page', 'subpage', '페이지', '하위 페이지'],
  'block.paragraph': ['text', 'paragraph', 'p', '텍스트', '텍', '텍스'],
  'block.heading1': ['h1', 'heading1', 'heading 1', '제목1', '제목', '제'],
  'block.heading2': ['h2', 'heading2', 'heading 2', '제목2', '제목', '제'],
  'block.heading4': ['h4', 'heading4', 'heading 4', '제목4', '제목 4'],
  'block.heading3': ['h3', 'heading3', 'heading 3', '제목3', '제목', '제'],
  'block.bulletListItem': ['bullet', 'bulleted', 'list', 'ul', '글머리', '목록', '글'],
  'block.numberedListItem': ['number', 'numbered', 'ordered', 'ol', '번호', '목록', '번'],
  'block.checkListItem': ['todo', 'check', 'checkbox', 'task', '할일', '할', '체크'],
  'block.codeBlock': ['code', 'codeblock', '코드', '코'],
  'block.toggle': ['toggle', 'toggle list', 'collapsible', '토글', '토글 목록'],
  'block.quote': ['quote', 'blockquote', '인용', '인'],
  'block.mathBlock': ['math', 'latex', 'equation', '수식', '수', 'katex'],
  'block.urlEmbed': ['url', 'embed', 'link', 'bookmark', '임베드', '링크', '북마크'],
  'dbx.link.insert': ['linked', 'database', 'data source', '연결', '데이터베이스', '데이터 소스'],
  'dbx.create.inline': ['database', 'database inline', 'inline database', 'table view', '데이터베이스', '인라인', '표 보기'],
  'dbx.create.page': ['database', 'database full page', 'full page database', '데이터베이스', '전체 페이지'],
  'dbx.create.form': ['form', 'survey', '폼', '양식', '설문'],
  'dbx.create.map': ['map', '지도'],
  'dbx.create.feed': ['feed', '피드'],
  'dbx.create.dashboard': ['dash', 'dashboard', '대시보드'],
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
  databaseMode?: DatabaseBlockMode;
}

/** Available AI action items for the AI mode menu. */
const AI_ITEMS: SlashItem[] = [
  {
    type: 'paragraph',
    labelKey: 'slash.ai.continue',
    searchAliasKey: 'slash.ai.continue',
    icon: AI_ICON,
    aiAction: 'continue',
  },
  {
    type: 'paragraph',
    labelKey: 'slash.ai.write',
    searchAliasKey: 'slash.ai.write',
    icon: AI_ICON,
    aiAction: 'write',
  },
  {
    type: 'paragraph',
    labelKey: 'slash.ai.summarize',
    searchAliasKey: 'slash.ai.summarize',
    icon: AI_ICON,
    aiAction: 'summarize',
  },
  {
    type: 'paragraph',
    labelKey: 'slash.ai.actionItems',
    searchAliasKey: 'slash.ai.actionItems',
    icon: AI_ICON,
    aiAction: 'action-items',
  },
  {
    type: 'paragraph',
    labelKey: 'slash.ai.brainstorm',
    searchAliasKey: 'slash.ai.brainstorm',
    icon: AI_ICON,
    aiAction: 'brainstorm',
  },
  {
    type: 'paragraph',
    labelKey: 'slash.ai.table',
    searchAliasKey: 'slash.ai.table',
    icon: AI_ICON,
    aiAction: 'table',
  },
  {
    type: 'paragraph',
    labelKey: 'slash.ai.flowchart',
    searchAliasKey: 'slash.ai.flowchart',
    icon: AI_ICON,
    aiAction: 'flowchart',
  },
];

const BLOCK_ITEMS: SlashItem[] = BLOCK_TYPES.map((item) => ({
  ...item,
  searchAliasKey: item.labelKey,
}));
const CHILD_PAGE_ITEM: SlashItem = {
  type: 'paragraph', labelKey: 'block.page', searchAliasKey: 'block.page',
  icon: <FileText size={18} strokeWidth={1.75} />,
};
const LINKED_DATABASE_ITEM: SlashItem = {
  type: 'linkedDatabase',
  labelKey: 'dbx.link.insert',
  searchAliasKey: 'dbx.link.insert',
  icon: <Database size={18} strokeWidth={1.75} />,
};
const CREATE_DATABASE_ITEMS: SlashItem[] = [
  { type: 'linkedDatabase', labelKey: 'dbx.create.inline', searchAliasKey: 'dbx.create.inline',
    icon: <Table2 size={18} strokeWidth={1.75} />, databaseMode: 'inline' },
  { type: 'linkedDatabase', labelKey: 'dbx.create.page', searchAliasKey: 'dbx.create.page',
    icon: <Database size={18} strokeWidth={1.75} />, databaseMode: 'page' },
  { type: 'linkedDatabase', labelKey: 'dbx.create.form', searchAliasKey: 'dbx.create.form',
    icon: <ClipboardList size={18} strokeWidth={1.75} />, databaseMode: 'form' },
  { type: 'linkedDatabase', labelKey: 'dbx.create.map', searchAliasKey: 'dbx.create.map',
    icon: <MapIcon size={18} strokeWidth={1.75} />, databaseMode: 'map' },
  { type: 'linkedDatabase', labelKey: 'dbx.create.feed', searchAliasKey: 'dbx.create.feed',
    icon: <Newspaper size={18} strokeWidth={1.75} />, databaseMode: 'feed' },
  { type: 'linkedDatabase', labelKey: 'dbx.create.dashboard', searchAliasKey: 'dbx.create.dashboard',
    icon: <LayoutDashboard size={18} strokeWidth={1.75} />, databaseMode: 'dashboard' },
];
const RECENT_KEY = 'quilt.slash.recent';
const DEFAULT_SUGGESTIONS = [
  'block.paragraph',
  'block.heading1',
  'block.bulletListItem',
  'block.urlEmbed',
];
const SHORTCUTS: Record<string, string> = {
  'block.heading1': '#',
  'block.heading2': '##',
  'block.heading3': '###',
  'block.heading4': '####',
  'block.bulletListItem': '-',
  'block.numberedListItem': '1.',
  'block.checkListItem': '[]',
  'block.toggle': '>',
  'block.quote': '|',
  'block.codeBlock': '```',
  'block.mathBlock': '$$',
};
interface RecentCommand {
  key: string;
  at: number;
}
function recentCommands(): RecentCommand[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(value)
      ? value
          .filter(
            (entry): entry is RecentCommand =>
              !!entry &&
              typeof entry.key === 'string' &&
              Number.isFinite(entry.at) &&
              BLOCK_ITEMS.some((item) => item.labelKey === entry.key),
          )
          .slice(-64)
      : [];
  } catch {
    return [];
  }
}
function suggestions(): SlashItem[] {
  const scores = new Map<string, number>();
  for (const event of recentCommands())
    scores.set(
      event.key,
      (scores.get(event.key) || 0) +
        Math.pow(0.5, Math.max(0, Date.now() - event.at) / (7 * 24 * 60 * 60 * 1000)),
    );
  const keys = [...scores].sort((a, b) => b[1] - a[1]).map(([key]) => key);
  return [...new Set([...keys, ...DEFAULT_SUGGESTIONS])]
    .slice(0, 4)
    .map((key) => BLOCK_ITEMS.find((item) => item.labelKey === key)!);
}
function remember(item: SlashItem) {
  if (item.aiAction) return;
  try {
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify([...recentCommands(), { key: item.labelKey, at: Date.now() }].slice(-64)),
    );
  } catch {
    /* Optional menu preferences. */
  }
}
const normalize = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, '');
function searchScore(item: SlashItem, label: string, query: string) {
  const values = [
    label,
    ...(SEARCH_ALIASES[item.searchAliasKey] || []),
    SHORTCUTS[item.labelKey] || '',
  ].map(normalize);
  const needle = normalize(query);
  return values.some((value) => value === needle)
    ? 3
    : values.some((value) => value.startsWith(needle))
      ? 2
      : values.some((value) => value.includes(needle))
        ? 1
        : 0;
}

function SlashCommands({
  menu,
  onAiAction,
  onCreateChild,
  onLinkedDatabase,
  onCreateDatabase,
}: {
  menu: SlashMenuState;
  onAiAction: (action: string, blockId: string) => void;
  onCreateChild?: (blockId: string) => void;
  onLinkedDatabase?: (blockId: string) => void;
  onCreateDatabase?: QuiltEditorProps['onCreateDatabase'];
}) {
  const { t } = useI18n(),
    { outline, dispatch, updateSlashFilter, closeSlashMenu, openSlashMenu } = useEditorContext();
  const [selection, setSelection] = useState({ query: menu.filter, index: 0 });
  const [, setLayoutRevision] = useState(0);
  const [recommended] = useState(suggestions);
  const rootRef = useRef<HTMLDivElement>(null),
    inputRef = useRef<HTMLInputElement>(null),
    listRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false),
    listId = useId();
  const blockItems = [
    ...BLOCK_ITEMS,
    ...(onCreateChild ? [CHILD_PAGE_ITEM] : []),
    ...(onCreateDatabase ? CREATE_DATABASE_ITEMS : []),
    ...(onLinkedDatabase ? [LINKED_DATABASE_ITEM] : []),
  ];
  const items = menu.mode === 'ai' ? AI_ITEMS : blockItems;
  const searching = !!normalize(menu.filter);
  const matches = searching
    ? items
        .map((item) => ({ item, score: searchScore(item, t(item.labelKey), menu.filter) }))
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((row) => row.item)
    : items;
  const groups = searching
    ? [{ key: 'results', title: t('slash.results'), items: matches }]
    : menu.mode === 'ai'
      ? [{ key: 'ai', title: t('slash.aiTitle'), items: matches }]
      : [
          { key: 'suggested', title: t('slash.suggested'), items: recommended },
          { key: 'basic', title: t('slash.basic'), items: matches },
        ];
  const rows = groups.flatMap((group) => group.items.map((item) => ({ item, group: group.key })));
  const selectedIndex =
    selection.query === menu.filter ? Math.max(0, Math.min(selection.index, rows.length - 1)) : 0;
  const selectIndex = (index: number) => setSelection({ query: menu.filter, index });

  const dismiss = useCallback(
    (keepQuery = true, restoreFocus = true) => {
      if (keepQuery) {
        const block = outline.blocks.find((block) => block.id === menu.blockId);
        if (block)
          dispatch({
            type: 'UPDATE_BLOCK_CONTENT',
            id: block.id,
            content: [
              ...block.content,
              {
                type: 'text',
                text: (menu.mode === 'blocks' ? '/' : ' ') + menu.filter,
                styles: {},
              },
            ],
          });
      }
      closeSlashMenu();
      if (restoreFocus) focusBlock(menu.blockId, 'end');
    },
    [outline.blocks, menu, dispatch, closeSlashMenu],
  );

  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    let frame = 0;
    const outside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) dismiss(true, false);
    };
    const scroll = (event: Event) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = document
          .querySelector(`[data-block-id="${menu.blockId}"] [contenteditable]`)
          ?.getBoundingClientRect();
        if (!rect || rect.bottom < 44 || rect.top > window.innerHeight - 8) dismiss(true, false);
        else setLayoutRevision((value) => value + 1);
      });
    };
    const resize = () => dismiss(true, false);
    document.addEventListener('mousedown', outside);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', resize);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', resize);
    };
  }, [dismiss, menu.blockId]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, menu.filter]);

  const select = (item: SlashItem) => {
    if (item === CHILD_PAGE_ITEM) {
      closeSlashMenu();
      onCreateChild?.(menu.blockId);
      return;
    }
    if (item.databaseMode) {
      closeSlashMenu();
      onCreateDatabase?.(menu.blockId, item.databaseMode);
      return;
    }
    if (item.type === 'linkedDatabase') {
      closeSlashMenu();
      onLinkedDatabase?.(menu.blockId);
      return;
    }
    remember(item);
    if (item.aiAction) {
      onAiAction(item.aiAction, menu.blockId);
      closeSlashMenu();
      return;
    }
    flushSync(() => {
      dispatch({ type: 'TURN_INTO', id: menu.blockId, blockType: item.type, props: item.props });
      closeSlashMenu();
    });
    focusBlockNow(menu.blockId, 'end');
  };
  const keyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length)
        selectIndex(
          Math.max(
            0,
            Math.min(rows.length - 1, selectedIndex + (event.key === 'ArrowDown' ? 1 : -1)),
          ),
        );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (rows[selectedIndex]) select(rows[selectedIndex].item);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else if (event.key === 'Backspace' && !menu.filter) {
      event.preventDefault();
      dismiss(false);
    } else if (event.key === ' ' && !menu.filter && menu.mode === 'blocks') {
      event.preventDefault();
      openSlashMenu(menu.blockId, menu.x, menu.y, 'ai');
    }
  };

  const editable = document.querySelector(`[data-block-id="${menu.blockId}"] [contenteditable]`);
  const rect = editable?.getBoundingClientRect();
  const width = Math.min(324, window.innerWidth - 16),
    maxHeight = Math.min(448, Math.max(128, window.innerHeight * 0.4), window.innerHeight - 16);
  const height = Math.min(
    maxHeight,
    rows.length * 32 + groups.length * 28 + (groups.length - 1) * 8 + 46 + (rows.length ? 0 : 48),
  );
  let top = rect ? rect.bottom + 8 : menu.y;
  if (top + height > window.innerHeight - 8) top = (rect?.top ?? menu.y) - height - 8;
  top = Math.max(8, Math.min(top, window.innerHeight - height - 8));
  const left = Math.max(8, Math.min(rect?.left ?? menu.x, window.innerWidth - width - 8));
  const theme = editable?.closest('.quilt-editor')?.getAttribute('data-theme') || undefined;
  return createPortal(
    <div ref={rootRef} data-theme={theme}>
      <div
        className="quilt-slash-query"
        style={{
          top: rect?.top ?? Math.max(8, menu.y - 32),
          left: rect?.left ?? left,
          maxWidth: Math.max(80, window.innerWidth - (rect?.left ?? left) - 8),
        }}
      >
        <span aria-hidden="true">{menu.mode === 'ai' ? AI_ICON : '/'}</span>
        <input
          ref={inputRef}
          role="combobox"
          aria-label={t('slash.search')}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={rows.length ? `${listId}-${selectedIndex}` : undefined}
          placeholder={t('slash.search')}
          value={menu.filter}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => updateSlashFilter(event.target.value)}
          onKeyDown={keyDown}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            updateSlashFilter(event.currentTarget.value);
          }}
        />
      </div>
      <div
        className="quilt-slash-menu"
        role="dialog"
        aria-label={t('slash.commands')}
        style={{ top, left, width, maxHeight }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
          }
        }}
      >
        <div
          className="quilt-slash-list"
          role="listbox"
          aria-label={t('slash.commands')}
          id={listId}
          ref={listRef}
        >
          {groups.map((group) => (
            <div
              key={group.key}
              role="group"
              aria-labelledby={`${listId}-${group.key}`}
              className="quilt-slash-group"
            >
              <div className="quilt-slash-section" id={`${listId}-${group.key}`}>
                {group.title}
              </div>
              {group.items.map((item) => {
                const index = rows.findIndex((row) => row.group === group.key && row.item === item);
                return (
                  <button
                    key={item.labelKey}
                    id={`${listId}-${index}`}
                    type="button"
                    role="option"
                    aria-selected={selectedIndex === index}
                    tabIndex={-1}
                    className={`quilt-slash-item${selectedIndex === index ? ' selected' : ''}`}
                    onMouseEnter={() => selectIndex(index)}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      select(item);
                    }}
                  >
                    <span className="quilt-slash-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    <span>{t(item.labelKey)}</span>
                    {SHORTCUTS[item.labelKey] && (
                      <span className="quilt-slash-shortcut" aria-hidden="true">
                        {SHORTCUTS[item.labelKey]}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
          {!rows.length && (
            <div className="quilt-slash-empty" role="status">
              {t('slash.noResults')}
            </div>
          )}
        </div>
        <button
          className="quilt-slash-footer"
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => dismiss()}
        >
          {t('slash.close')}
          <span aria-hidden="true">esc</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

export function SlashMenu({ onCreateChild, onLinkedDatabase, onCreateDatabase }: {
  onCreateChild?: (blockId: string) => void;
  onLinkedDatabase?: (blockId: string) => void;
  onCreateDatabase?: QuiltEditorProps['onCreateDatabase'];
}) {
  const { slashMenu } = useEditorContext();
  const [aiAction, setAiAction] = useState<{ action: string; blockId: string } | null>(null);
  if (aiAction)
    return (
      <AiPromptInput
        blockId={aiAction.blockId}
        action={aiAction.action}
        onClose={() => setAiAction(null)}
      />
    );
  return slashMenu ? (
    <SlashCommands
      key={`${slashMenu.blockId}-${slashMenu.mode}`}
      menu={slashMenu}
      onAiAction={(action, blockId) => setAiAction({ action, blockId })}
      onCreateChild={onCreateChild}
      onLinkedDatabase={onLinkedDatabase}
      onCreateDatabase={onCreateDatabase}
    />
  ) : null;
}
