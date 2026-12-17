/**
 * EditorContext - Central state management for the block editor.
 *
 * Provides React Context for sharing editor state, dispatch functions,
 * and UI state (menus, toolbars, selection) across all editor components.
 * Implements undo/redo with debounced content history.
 */
import {
  createContext,
  useContext,
  useReducer,
  useMemo,
  useRef,
  useEffect,
  useState,
  useCallback,
} from 'react';
import type {
  Block,
  BlockType,
  BlockProps,
  InlineContent,
  CustomBlockRenderer,
  MentionPageItem,
} from './types';
import { toggleRangeStyle, type InlineStyle } from './blockCommands';
import { deepClone, flattenBlocks } from './utils';
import { detachBlocks, documentOutline, duplicateTree, editSiblings, moveBlocks, replaceVisibleRange, type MovePosition } from './blockTree';
import type { CollaborationClient } from './collaboration';

/** Maximum number of undo history snapshots to retain. */
const MAX_HISTORY = 100;

/** Debounce interval for content changes before creating undo snapshots. */
const CONTENT_DEBOUNCE_MS = 500;

/**
 * Core editor state containing the block tree.
 *
 * @property blocks - Array of blocks representing the document structure
 */
interface EditorState {
  blocks: Block[];
}

/**
 * Union type of all possible editor actions.
 *
 * Supports block CRUD operations, movement, and type transformations.
 */
type HistoryEffect = (redo: boolean, apply: () => void) => Promise<void>;

type EditorAction =
  | { type: 'STYLE_RANGE'; ids: string[]; style: InlineStyle; start?: number; end?: number }
  | { type: 'SET_BLOCKS'; blocks: Block[] }
  | { type: 'REPLACE_VISIBLE_RANGE'; ids: string[]; blocks: Block[] }
  | { type: 'REPLACE_BLOCK_RANGE'; ids: string[]; blocks: Block[]; history?: HistoryEffect }
  | { type: 'UPDATE_BLOCK'; id: string; updates: Partial<Block> }
  | { type: 'UPDATE_BLOCK_CONTENT'; id: string; content: InlineContent[] }
  | { type: 'UPDATE_BLOCK_PROPS'; id: string; props: Partial<BlockProps> }
  | { type: 'INSERT_BLOCK_AFTER'; afterId: string; block: Block }
  | { type: 'INSERT_LINKED_VIEW'; beforeId: string; block: Block; trailing: Block }
  | { type: 'DELETE_SELECTION'; ids: string[]; fallback: Block }
  | { type: 'DELETE_BLOCK'; id: string }
  | { type: 'MOVE_BLOCK'; fromId: string; toId: string; position: MovePosition }
  | { type: 'MOVE_BLOCKS'; ids: string[]; toId: string; position: MovePosition }
  | { type: 'DUPLICATE_BLOCK'; id: string }
  | { type: 'TURN_INTO'; id: string; blockType: BlockType; props?: Partial<BlockProps> };

function editorReducer(state: EditorState, action: EditorAction): EditorState {
  const roots = state.blocks;
  if (action.type === 'STYLE_RANGE') {
    const blocks = toggleRangeStyle(roots, action.ids, action.style, action.start, action.end);
    return blocks === roots ? state : { blocks };
  }
  if (action.type === 'SET_BLOCKS') return { blocks: action.blocks };
  if (action.type === 'REPLACE_VISIBLE_RANGE')
    return { blocks: replaceVisibleRange(roots, action.ids, action.blocks) };
  if (action.type === 'MOVE_BLOCK' || action.type === 'MOVE_BLOCKS') {
    const ids = action.type === 'MOVE_BLOCK' ? [action.fromId] : action.ids;
    return { blocks: moveBlocks(roots, ids, action.toId, action.position) };
  }
  if (action.type === 'DELETE_SELECTION' || action.type === 'DELETE_BLOCK') {
    const ids = action.type === 'DELETE_SELECTION' ? action.ids : [action.id];
    const remaining = detachBlocks(roots, new Set(ids));
    if (remaining.length) return { blocks: remaining };
    return action.type === 'DELETE_SELECTION' ? { blocks: [action.fallback] } : state;
  }
  const id = action.type === 'INSERT_BLOCK_AFTER' ? action.afterId
    : action.type === 'INSERT_LINKED_VIEW' ? action.beforeId
    : action.type === 'REPLACE_BLOCK_RANGE' ? action.ids[0] : action.id;
  const blocks = editSiblings(roots, id, (siblings, index) => {
    const block = siblings[index];
    const next = siblings.slice();
    switch (action.type) {
      case 'REPLACE_BLOCK_RANGE': {
        if (!action.blocks.length || action.ids.some((key, i) => siblings[index + i]?.id !== key)) return siblings;
        next.splice(index, action.ids.length, ...action.blocks);
        break;
      }
      case 'UPDATE_BLOCK':
        next[index] = { ...block, ...action.updates };
        break;
      case 'UPDATE_BLOCK_CONTENT':
        next[index] = { ...block, content: action.content };
        break;
      case 'UPDATE_BLOCK_PROPS':
        next[index] = { ...block, props: { ...block.props, ...action.props } };
        break;
      case 'INSERT_BLOCK_AFTER':
        next.splice(index + 1, 0, action.block);
        break;
      case 'INSERT_LINKED_VIEW':
        next.splice(index, 0, action.block);
        break;
      case 'DUPLICATE_BLOCK': {
        next.splice(index + 1, 0, duplicateTree(block));
        break;
      }
      case 'TURN_INTO':
        next[index] = { ...block, type: action.blockType, props: { ...block.props, ...action.props } };
        break;
    }
    return next;
  });
  if (blocks === roots && action.type === 'INSERT_LINKED_VIEW')
    return { blocks: [...roots, action.block, action.trailing] };
  return blocks === roots ? state : { blocks };
}

/**
 * State for the block context menu (right-click menu).
 *
 * @property blockId - ID of the block the menu applies to
 * @property x - Horizontal position for menu placement
 * @property y - Vertical position for menu placement
 */
export interface ContextMenuState {
  blockId: string;
  x: number;
  y: number;
}

/**
 * State for the slash command menu.
 *
 * @property blockId - ID of the block where slash was typed
 * @property x - Horizontal position for menu placement
 * @property y - Vertical position for menu placement
 * @property filter - Current text filter after the slash
 * @property mode - Menu mode: 'blocks' for block types, 'ai' for AI commands
 */
export interface SlashMenuState {
  blockId: string;
  x: number;
  y: number;
  filter: string;
  mode: 'blocks' | 'ai';
}

/**
 * Represents a text selection spanning multiple blocks.
 *
 * @property blockIds - Ordered array of all selected block IDs
 * @property startBlockId - ID of the block where selection begins
 * @property endBlockId - ID of the block where selection ends
 * @property startCharOffset - Character offset within the start block
 * @property endCharOffset - Character offset within the end block
 */
export interface CrossBlockSelection {
  blockIds: string[];
  startBlockId: string;
  endBlockId: string;
  startCharOffset: number;
  endCharOffset: number;
}

/**
 * State for the floating format toolbar.
 *
 * @property x - Horizontal position for toolbar placement
 * @property y - Vertical position for toolbar placement
 * @property crossBlockSelection - Optional cross-block selection data
 */
export interface FormatToolbarState {
  x: number;
  y: number;
  crossBlockSelection?: CrossBlockSelection;
}

/**
 * State for the page mention autocomplete menu.
 *
 * @property blockId - ID of the block where @ was typed
 * @property x - Horizontal position for menu placement
 * @property y - Vertical position for menu placement
 * @property filter - Current text filter after the @ symbol
 * @property triggerOffset - Character offset where @ was typed
 */
export interface MentionMenuState {
  blockId: string;
  x: number;
  y: number;
  filter: string;
  triggerOffset: number;
}

/**
 * Complete context value provided to all editor components.
 *
 * Contains editor state, dispatch function, menu states and handlers,
 * selection management, and undo/redo functionality.
 */
interface EditorContextValue {
  /** Current editor state containing blocks */
  state: EditorState;
  outline: ReturnType<typeof documentOutline>;
  closed: ReadonlySet<string>;
  toggleAll: () => void;
  setClosed: (id: string, closed: boolean) => void;
  /** Dispatch function for editor actions */
  dispatch: React.Dispatch<EditorAction>;
  /** Custom block type renderers provided by the consumer */
  customBlockRenderers: Record<string, CustomBlockRenderer>;
  /** Current context menu state, null when closed */
  contextMenu: ContextMenuState | null;
  /** Opens context menu at specified position for a block */
  openContextMenu: (blockId: string, x: number, y: number) => void;
  /** Closes the context menu */
  closeContextMenu: () => void;
  /** Current slash menu state, null when closed */
  slashMenu: SlashMenuState | null;
  /** Opens slash menu at specified position */
  openSlashMenu: (blockId: string, x: number, y: number, mode?: 'blocks' | 'ai') => void;
  /** Updates the filter text in slash menu */
  updateSlashFilter: (filter: string) => void;
  /** Closes the slash menu */
  closeSlashMenu: () => void;
  /** Pending database block whose source picker is open. */
  linkedDatabaseAnchor: string | undefined;
  setLinkedDatabaseAnchor?: (id: string | undefined) => void;
  /** Current format toolbar state, null when closed */
  formatToolbar: FormatToolbarState | null;
  /** Opens format toolbar at specified position */
  openFormatToolbar: (x: number, y: number, crossBlockSelection?: CrossBlockSelection) => void;
  /** Closes the format toolbar */
  closeFormatToolbar: () => void;
  /** Current mention menu state, null when closed */
  mentionMenu: MentionMenuState | null;
  /** Opens mention menu at specified position */
  openMentionMenu: (blockId: string, x: number, y: number, triggerOffset: number) => void;
  /** Updates the filter text in mention menu */
  updateMentionFilter: (filter: string) => void;
  /** Closes the mention menu */
  closeMentionMenu: () => void;
  /** Available pages for @ mentions */
  mentionPages: MentionPageItem[];
  /** Set of currently selected block IDs */
  selectedBlockIds: Set<string>;
  /** Updates the selected block IDs */
  setSelectedBlockIds: (ids: Set<string>) => void;
  /** Clears all block selection */
  clearSelection: () => void;
  /** Reverts to previous state */
  undo: () => void;
  /** Reapplies previously undone state */
  redo: () => void;
  /** Saves current state to undo history */
  saveSnapshot: () => void;
}

const EditorCtx = createContext<EditorContextValue | null>(null);

/**
 * Hook to access the editor context.
 *
 * Must be called within an EditorProvider component tree.
 * Throws an error if used outside of the provider.
 *
 * @returns The editor context value with state and dispatch functions
 * @throws Error if called outside EditorProvider
 */
export function useEditorContext() {
  const ctx = useContext(EditorCtx);
  if (!ctx) throw new Error('useEditorContext must be used within EditorProvider');
  return ctx;
}

/**
 * Props for the EditorProvider component.
 *
 * @property initialBlocks - Initial block structure for the editor
 * @property onChange - Callback fired when blocks change
 * @property customBlockRenderers - Custom renderers for block types
 * @property mentionPages - Available pages for @ mentions
 * @property children - Child components that will have access to context
 */
interface EditorProviderProps {
  collaboration?: CollaborationClient;
  canLinkDatabase?: boolean;
  initialBlocks: Block[];
  onChange?: (blocks: Block[]) => void;
  customBlockRenderers?: Record<string, CustomBlockRenderer>;
  mentionPages?: MentionPageItem[];
  children: React.ReactNode;
}

/**
 * Provider component that wraps the editor and provides context.
 *
 * Sets up the editor state reducer, undo/redo history, and all
 * menu/toolbar state management. Children can access the context
 * via the useEditorContext hook.
 *
 * @param props - EditorProviderProps
 * @returns React element wrapping children with editor context
 */
export function EditorProvider({
  initialBlocks,
  collaboration,
  canLinkDatabase = false,
  onChange,
  customBlockRenderers,
  mentionPages,
  children,
}: EditorProviderProps) {
  const [startingBlocks] = useState(() =>
    collaboration ? collaboration.getBlocks() : initialBlocks,
  );
  const [state, rawDispatch] = useReducer(editorReducer, { blocks: startingBlocks });
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const renderers = customBlockRenderers || {};

  // --- Undo/Redo history ---
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    if (!collaboration) return;
    let composing = false,
      deferred = false;
    const apply = () => {
      if (composing) {
        deferred = true;
        return;
      }
      const blocks = collaboration.getBlocks();
      stateRef.current = { blocks };
      rawDispatch({ type: 'SET_BLOCKS', blocks });
    };
    const isDocumentInput = (event: Event) =>
      event.target instanceof Element &&
      !!event.target.closest('.quilt-editor [contenteditable="true"]');
    const start = (event: Event) => {
      if (isDocumentInput(event)) composing = true;
    };
    const end = (event: Event) => {
      if (!isDocumentInput(event)) return;
      composing = false;
      if (deferred) {
        deferred = false;
        queueMicrotask(apply);
      }
    };
    const unsubscribe = collaboration.subscribe(apply);
    document.addEventListener('compositionstart', start, true);
    document.addEventListener('compositionend', end, true);
    apply();
    return () => {
      unsubscribe();
      document.removeEventListener('compositionstart', start, true);
      document.removeEventListener('compositionend', end, true);
    };
  }, [collaboration]);

  /** History stacks for undo/redo functionality */
  const historyRef = useRef<{
    past: Block[][];
    future: Block[][];
  }>({ past: [], future: [] });

  /** Prevents multiple snapshots within the same microtask */
  const batchRef = useRef(false);

  /** Tracks content edit debouncing to avoid excessive snapshots */
  const contentDebounceRef = useRef({ time: 0, blockId: '' });

  /**
   * Saves current state to undo history.
   *
   * Deep clones the current blocks and pushes to past stack.
   * Clears future stack since new changes invalidate redo history.
   * Enforces MAX_HISTORY limit by removing oldest entries.
   */
  const pushSnapshot = useCallback(() => {
    const h = historyRef.current;
    const snapshot = deepClone(stateRef.current.blocks);
    h.past.push(snapshot);
    if (h.past.length > MAX_HISTORY) h.past.shift();
    h.future = [];
  }, []);

  // Stack items identify the exact structural edit, even across intervening typing.
  const effects = useRef(new WeakMap<object, HistoryEffect>());
  const historyItem = useCallback((redo: boolean) => {
    if (collaboration) return collaboration.historyItem(redo);
    const stack = redo ? historyRef.current.future : historyRef.current.past;
    return stack[stack.length - 1];
  }, [collaboration]);

  /**
   * Enhanced dispatch that manages undo history.
   *
   * Wraps the raw dispatch to automatically create undo snapshots.
   * Content edits are debounced to avoid excessive history entries
   * during typing. Structural changes always create a snapshot.
   *
   * @param action - The editor action to dispatch
   */
  const dispatch: React.Dispatch<EditorAction> = useCallback(
    (action: EditorAction) => {
      const register = () => {
        if (action.type === 'REPLACE_BLOCK_RANGE' && action.history) {
          const item = historyItem(false);
          if (item) effects.current.set(item, action.history);
        }
      };
      if (collaboration) {
        const next = editorReducer(stateRef.current, action);
        collaboration.edit(next.blocks, action.type !== 'UPDATE_BLOCK_CONTENT');
        register();
        return;
      }
      const now = Date.now();
      const cd = contentDebounceRef.current;

      if (action.type === 'UPDATE_BLOCK_CONTENT') {
        // Debounce content edits: only push snapshot if >500ms or different block
        if (now - cd.time > CONTENT_DEBOUNCE_MS || cd.blockId !== action.id) {
          if (!batchRef.current) {
            pushSnapshot();
            batchRef.current = true;
            Promise.resolve().then(() => {
              batchRef.current = false;
            });
          }
          cd.time = now;
          cd.blockId = action.id;
        }
      } else if (action.type !== 'SET_BLOCKS') {
        // Structural change: always push (but only once per microtask batch)
        if (!batchRef.current) {
          pushSnapshot();
          batchRef.current = true;
          Promise.resolve().then(() => {
            batchRef.current = false;
          });
        }
        cd.time = 0;
        cd.blockId = '';
      }

      register();
      rawDispatch(action);
    },
    [pushSnapshot, collaboration, historyItem],
  );

  const stepHistory = useCallback((redo: boolean) => {
    const item = historyItem(redo);
    if (!item) return;
    const effect = effects.current.get(item);
    const apply = () => {
      if (historyItem(redo) !== item) return;
      if (collaboration) {
        if (redo) collaboration.redo();
        else collaboration.undo();
      } else {
        const { past, future } = historyRef.current;
        (redo ? past : future).push(deepClone(stateRef.current.blocks));
        rawDispatch({ type: 'SET_BLOCKS', blocks: (redo ? future : past).pop()! });
        contentDebounceRef.current = { time: 0, blockId: '' };
      }
      if (effect) {
        const opposite = historyItem(!redo);
        if (opposite) effects.current.set(opposite, effect);
      }
    };
    if (effect) void effect(redo, apply);
    else apply();
  }, [collaboration, historyItem]);
  const undo = useCallback(() => stepHistory(false), [stepHistory]);
  const redo = useCallback(() => stepHistory(true), [stepHistory]);

  // --- Context Menu State ---
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  /**
   * Opens the block context menu at the specified position.
   *
   * @param blockId - ID of the block to show menu for
   * @param x - Horizontal position in pixels
   * @param y - Vertical position in pixels
   */
  const openContextMenu = useCallback((blockId: string, x: number, y: number) => {
    setContextMenu({ blockId, x, y });
  }, []);

  /** Closes the context menu. */
  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  // --- Slash Menu State ---
  const [slashMenu, setSlashMenu] = useState<SlashMenuState | null>(null);
  const [linkedDatabaseAnchor, setLinkedDatabaseAnchor] = useState<string>();

  /**
   * Opens the slash command menu at the specified position.
   *
   * @param blockId - ID of the block containing the slash
   * @param x - Horizontal position in pixels
   * @param y - Vertical position in pixels
   * @param mode - Menu mode: 'blocks' for block types, 'ai' for AI commands
   */
  const openSlashMenu = useCallback(
    (blockId: string, x: number, y: number, mode: 'blocks' | 'ai' = 'blocks') => {
      setSlashMenu({ blockId, x, y, filter: '', mode });
    },
    [],
  );

  /**
   * Updates the filter text in the slash menu.
   *
   * @param filter - New filter text to apply
   */
  const updateSlashFilter = useCallback((filter: string) => {
    setSlashMenu((prev) => (prev ? { ...prev, filter } : null));
  }, []);

  /** Closes the slash menu. */
  const closeSlashMenu = useCallback(() => {
    setSlashMenu(null);
  }, []);

  // --- Format Toolbar State ---
  const [formatToolbar, setFormatToolbar] = useState<FormatToolbarState | null>(null);

  /**
   * Opens the format toolbar at the specified position.
   *
   * @param x - Horizontal position in pixels
   * @param y - Vertical position in pixels
   * @param crossBlockSelection - Optional cross-block selection data
   */
  const openFormatToolbar = useCallback(
    (x: number, y: number, crossBlockSelection?: CrossBlockSelection) => {
      setFormatToolbar({ x, y, crossBlockSelection });
    },
    [],
  );

  /** Closes the format toolbar. */
  const closeFormatToolbar = useCallback(() => {
    setFormatToolbar(null);
  }, []);

  // --- Mention Menu State ---
  const [mentionMenu, setMentionMenu] = useState<MentionMenuState | null>(null);

  /**
   * Opens the mention menu at the specified position.
   *
   * @param blockId - ID of the block containing the @ symbol
   * @param x - Horizontal position in pixels
   * @param y - Vertical position in pixels
   * @param triggerOffset - Character offset where @ was typed
   */
  const openMentionMenu = useCallback(
    (blockId: string, x: number, y: number, triggerOffset: number) => {
      setMentionMenu({ blockId, x, y, filter: '', triggerOffset });
    },
    [],
  );

  /**
   * Updates the filter text in the mention menu.
   *
   * @param filter - New filter text to apply
   */
  const updateMentionFilter = useCallback((filter: string) => {
    setMentionMenu((prev) => (prev ? { ...prev, filter } : null));
  }, []);

  /** Closes the mention menu. */
  const closeMentionMenu = useCallback(() => {
    setMentionMenu(null);
  }, []);

  // Disclosure is a viewing preference, never a shared document mutation.
  const [closed, setClosedIds] = useState<Set<string>>(() => new Set());
  const setClosed = useCallback((id: string, collapse: boolean) => {
    setClosedIds((current) => {
      if (current.has(id) === collapse) return current;
      const next = new Set(current);
      if (collapse) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const toggleAll = useCallback(() => {
    const toggles = flattenBlocks(stateRef.current.blocks).filter((block) => block.type === 'toggle');
    setClosedIds((current) => toggles.some((block) => !current.has(block.id))
      ? new Set(toggles.map((block) => block.id)) : new Set());
  }, []);
  const outline = useMemo(() => documentOutline(state.blocks, closed), [state.blocks, closed]);

  // --- Block Selection State ---
  const [selectedBlockIds, setSelectedBlockIds] = useState<Set<string>>(new Set());

  /** Clears all selected block IDs. */
  const clearSelection = useCallback(() => {
    setSelectedBlockIds(new Set());
  }, []);

  /**
   * Effect: Notifies parent component of block changes.
   *
   * Uses ref to avoid recreating effect when onChange callback changes.
   * Fires whenever blocks array reference changes.
   */
  useEffect(() => {
    onChangeRef.current?.(state.blocks);
  }, [state.blocks]);

  return (
    <EditorCtx.Provider
      value={{
        state, outline, closed, setClosed, toggleAll,
        dispatch,
        customBlockRenderers: renderers,
        contextMenu,
        openContextMenu,
        closeContextMenu,
        slashMenu,
        openSlashMenu,
        updateSlashFilter,
        closeSlashMenu,
        linkedDatabaseAnchor,
        setLinkedDatabaseAnchor: canLinkDatabase ? setLinkedDatabaseAnchor : undefined,
        formatToolbar,
        openFormatToolbar,
        closeFormatToolbar,
        mentionMenu,
        openMentionMenu,
        updateMentionFilter,
        closeMentionMenu,
        mentionPages: mentionPages || [],
        selectedBlockIds,
        setSelectedBlockIds,
        clearSelection,
        undo,
        redo,
        saveSnapshot: pushSnapshot,
      }}
    >
      {children}
    </EditorCtx.Provider>
  );
}

export type { EditorAction };
