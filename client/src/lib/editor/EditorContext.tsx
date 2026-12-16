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
import { deepClone, findBlockIndex } from './utils';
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
type EditorAction =
  | { type: 'SET_BLOCKS'; blocks: Block[] }
  | { type: 'REPLACE_BLOCK_RANGE'; ids: string[]; blocks: Block[] }
  | { type: 'UPDATE_BLOCK'; id: string; updates: Partial<Block> }
  | { type: 'UPDATE_BLOCK_CONTENT'; id: string; content: InlineContent[] }
  | { type: 'UPDATE_BLOCK_PROPS'; id: string; props: Partial<BlockProps> }
  | { type: 'INSERT_BLOCK_AFTER'; afterId: string; block: Block }
  | { type: 'INSERT_LINKED_VIEW'; beforeId: string; block: Block; trailing: Block }
  | { type: 'DELETE_BLOCK'; id: string }
  | { type: 'MOVE_BLOCK'; fromId: string; toId: string; position: 'before' | 'after' }
  | { type: 'MOVE_BLOCKS'; ids: string[]; toId: string; position: 'before' | 'after' }
  | { type: 'DUPLICATE_BLOCK'; id: string }
  | { type: 'TURN_INTO'; id: string; blockType: BlockType; props?: Partial<BlockProps> };

function updateBlockProps(blocks: Block[], id: string, props: Partial<BlockProps>): Block[] {
  for (const [index, block] of blocks.entries()) {
    if (block.id === id) {
      const updated = blocks.slice();
      updated[index] = { ...block, props: { ...block.props, ...props } };
      return updated;
    }
    if (!block.children.length) continue;
    const children = updateBlockProps(block.children, id, props);
    if (children !== block.children) {
      const updated = blocks.slice();
      updated[index] = { ...block, children };
      return updated;
    }
  }
  return blocks;
}

/**
 * Reducer for editor state transitions.
 *
 * Handles all block operations including updates, insertions, deletions,
 * movement, duplication, and type transformations. Maintains immutability
 * by returning new state objects on changes.
 *
 * @param state - Current editor state
 * @param action - Action describing the state change
 * @returns New editor state after applying the action
 */
function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'SET_BLOCKS':
      return { ...state, blocks: action.blocks };

    case 'REPLACE_BLOCK_RANGE': {
      // A split or join is a single edit, including for collaboration and undo.
      const index = findBlockIndex(state.blocks, action.ids[0]);
      if (index < 0 || !action.blocks.length ||
          action.ids.some((id, offset) => state.blocks[index + offset]?.id !== id)) return state;
      const blocks = state.blocks.slice();
      blocks.splice(index, action.ids.length, ...action.blocks);
      return { ...state, blocks };
    }

    case 'UPDATE_BLOCK': {
      const blocks = state.blocks.map((b) =>
        b.id === action.id ? { ...b, ...action.updates } : b,
      );
      return { ...state, blocks };
    }

    case 'UPDATE_BLOCK_CONTENT': {
      const blocks = state.blocks.map((b) =>
        b.id === action.id ? { ...b, content: action.content } : b,
      );
      return { ...state, blocks };
    }

    case 'UPDATE_BLOCK_PROPS': {
      const blocks = updateBlockProps(state.blocks, action.id, action.props);
      return blocks === state.blocks ? state : { ...state, blocks };
    }

    case 'INSERT_BLOCK_AFTER': {
      const idx = findBlockIndex(state.blocks, action.afterId);
      if (idx === -1) return state;
      const blocks = [...state.blocks];
      blocks.splice(idx + 1, 0, action.block);
      return { ...state, blocks };
    }

    case 'INSERT_LINKED_VIEW': {
      const index = findBlockIndex(state.blocks, action.beforeId);
      const blocks = [...state.blocks];
      if (index >= 0) blocks.splice(index, 0, action.block);
      else blocks.push(action.block, action.trailing);
      return { ...state, blocks };
    }

    case 'DELETE_BLOCK': {
      if (state.blocks.length <= 1) return state;
      const blocks = state.blocks.filter((b) => b.id !== action.id);
      return { ...state, blocks };
    }

    case 'MOVE_BLOCK': {
      const blocks = [...state.blocks];
      const fromIdx = findBlockIndex(blocks, action.fromId);
      if (fromIdx === -1) return state;
      const [moved] = blocks.splice(fromIdx, 1);
      const toIdx = findBlockIndex(blocks, action.toId);
      if (toIdx === -1) return state;
      const insertIdx = action.position === 'before' ? toIdx : toIdx + 1;
      blocks.splice(insertIdx, 0, moved);
      return { ...state, blocks };
    }

    case 'MOVE_BLOCKS': {
      const idSet = new Set(action.ids);
      // Preserve original order of moved blocks
      const movedBlocks = state.blocks.filter((b) => idSet.has(b.id));
      const remaining = state.blocks.filter((b) => !idSet.has(b.id));
      const toIdx = remaining.findIndex((b) => b.id === action.toId);
      if (toIdx === -1) return state;
      const insertIdx = action.position === 'before' ? toIdx : toIdx + 1;
      remaining.splice(insertIdx, 0, ...movedBlocks);
      return { ...state, blocks: remaining };
    }

    case 'DUPLICATE_BLOCK': {
      const idx = findBlockIndex(state.blocks, action.id);
      if (idx === -1) return state;
      const original = state.blocks[idx];
      const cloned = deepClone(original);
      cloned.id = crypto.randomUUID?.() || String(Math.random());
      const blocks = [...state.blocks];
      blocks.splice(idx + 1, 0, cloned);
      return { ...state, blocks };
    }

    case 'TURN_INTO': {
      const blocks = state.blocks.map((b) => {
        if (b.id !== action.id) return b;
        return {
          ...b,
          type: action.blockType,
          props: { ...b.props, ...action.props },
        };
      });
      return { ...state, blocks };
    }

    default:
      return state;
  }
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
      if (collaboration) {
        const next = editorReducer(stateRef.current, action);
        collaboration.edit(next.blocks, action.type === 'REPLACE_BLOCK_RANGE' || action.type === 'TURN_INTO');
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

      rawDispatch(action);
    },
    [pushSnapshot, collaboration],
  );

  /**
   * Reverts to the previous state in history.
   *
   * Pops the last snapshot from past stack and applies it.
   * Pushes current state to future stack to enable redo.
   * Resets content debounce state to ensure clean history.
   */
  const undo = useCallback(() => {
    if (collaboration) {
      collaboration.undo();
      return;
    }
    const h = historyRef.current;
    if (h.past.length === 0) return;
    h.future.push(deepClone(stateRef.current.blocks));
    const prevBlocks = h.past.pop()!;
    rawDispatch({ type: 'SET_BLOCKS', blocks: prevBlocks });
    contentDebounceRef.current = { time: 0, blockId: '' };
  }, [collaboration]);

  /**
   * Reapplies a previously undone state.
   *
   * Pops the last snapshot from future stack and applies it.
   * Pushes current state to past stack to enable undo.
   * Resets content debounce state to ensure clean history.
   */
  const redo = useCallback(() => {
    if (collaboration) {
      collaboration.redo();
      return;
    }
    const h = historyRef.current;
    if (h.future.length === 0) return;
    h.past.push(deepClone(stateRef.current.blocks));
    const nextBlocks = h.future.pop()!;
    rawDispatch({ type: 'SET_BLOCKS', blocks: nextBlocks });
    contentDebounceRef.current = { time: 0, blockId: '' };
  }, [collaboration]);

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
        state,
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
