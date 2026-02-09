import { createContext, useContext, useReducer, useRef, useEffect, useState, useCallback } from 'react';
import type { Block, BlockType, BlockProps, InlineContent, CustomBlockRenderer, MentionPageItem } from './types';
import { deepClone, findBlockIndex } from './utils';

const MAX_HISTORY = 100;
const CONTENT_DEBOUNCE_MS = 500;

interface EditorState {
  blocks: Block[];
}

type EditorAction =
  | { type: 'SET_BLOCKS'; blocks: Block[] }
  | { type: 'UPDATE_BLOCK'; id: string; updates: Partial<Block> }
  | { type: 'UPDATE_BLOCK_CONTENT'; id: string; content: InlineContent[] }
  | { type: 'UPDATE_BLOCK_PROPS'; id: string; props: Partial<BlockProps> }
  | { type: 'INSERT_BLOCK_AFTER'; afterId: string; block: Block }
  | { type: 'DELETE_BLOCK'; id: string }
  | { type: 'MOVE_BLOCK'; fromId: string; toId: string; position: 'before' | 'after' }
  | { type: 'MOVE_BLOCKS'; ids: string[]; toId: string; position: 'before' | 'after' }
  | { type: 'DUPLICATE_BLOCK'; id: string }
  | { type: 'TURN_INTO'; id: string; blockType: BlockType; props?: Partial<BlockProps> };

function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'SET_BLOCKS':
      return { ...state, blocks: action.blocks };

    case 'UPDATE_BLOCK': {
      const blocks = state.blocks.map(b =>
        b.id === action.id ? { ...b, ...action.updates } : b
      );
      return { ...state, blocks };
    }

    case 'UPDATE_BLOCK_CONTENT': {
      const blocks = state.blocks.map(b =>
        b.id === action.id ? { ...b, content: action.content } : b
      );
      return { ...state, blocks };
    }

    case 'UPDATE_BLOCK_PROPS': {
      const blocks = state.blocks.map(b =>
        b.id === action.id ? { ...b, props: { ...b.props, ...action.props } } : b
      );
      return { ...state, blocks };
    }

    case 'INSERT_BLOCK_AFTER': {
      const idx = findBlockIndex(state.blocks, action.afterId);
      if (idx === -1) return state;
      const blocks = [...state.blocks];
      blocks.splice(idx + 1, 0, action.block);
      return { ...state, blocks };
    }

    case 'DELETE_BLOCK': {
      if (state.blocks.length <= 1) return state;
      const blocks = state.blocks.filter(b => b.id !== action.id);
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
      const movedBlocks = state.blocks.filter(b => idSet.has(b.id));
      const remaining = state.blocks.filter(b => !idSet.has(b.id));
      const toIdx = remaining.findIndex(b => b.id === action.toId);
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
      const blocks = state.blocks.map(b => {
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

export interface ContextMenuState {
  blockId: string;
  x: number;
  y: number;
}

export interface SlashMenuState {
  blockId: string;
  x: number;
  y: number;
  filter: string;
  mode: 'blocks' | 'ai';
}

export interface CrossBlockSelection {
  blockIds: string[];
  startBlockId: string;
  endBlockId: string;
  startCharOffset: number;
  endCharOffset: number;
}

export interface FormatToolbarState {
  x: number;
  y: number;
  crossBlockSelection?: CrossBlockSelection;
}

export interface MentionMenuState {
  blockId: string;
  x: number;
  y: number;
  filter: string;
  triggerOffset: number;
}

interface EditorContextValue {
  state: EditorState;
  dispatch: React.Dispatch<EditorAction>;
  customBlockRenderers: Record<string, CustomBlockRenderer>;
  contextMenu: ContextMenuState | null;
  openContextMenu: (blockId: string, x: number, y: number) => void;
  closeContextMenu: () => void;
  slashMenu: SlashMenuState | null;
  openSlashMenu: (blockId: string, x: number, y: number, mode?: 'blocks' | 'ai') => void;
  updateSlashFilter: (filter: string) => void;
  closeSlashMenu: () => void;
  formatToolbar: FormatToolbarState | null;
  openFormatToolbar: (x: number, y: number, crossBlockSelection?: CrossBlockSelection) => void;
  closeFormatToolbar: () => void;
  mentionMenu: MentionMenuState | null;
  openMentionMenu: (blockId: string, x: number, y: number, triggerOffset: number) => void;
  updateMentionFilter: (filter: string) => void;
  closeMentionMenu: () => void;
  mentionPages: MentionPageItem[];
  selectedBlockIds: Set<string>;
  setSelectedBlockIds: (ids: Set<string>) => void;
  clearSelection: () => void;
  undo: () => void;
  redo: () => void;
}

const EditorCtx = createContext<EditorContextValue | null>(null);

export function useEditorContext() {
  const ctx = useContext(EditorCtx);
  if (!ctx) throw new Error('useEditorContext must be used within EditorProvider');
  return ctx;
}

interface EditorProviderProps {
  initialBlocks: Block[];
  onChange?: (blocks: Block[]) => void;
  customBlockRenderers?: Record<string, CustomBlockRenderer>;
  mentionPages?: MentionPageItem[];
  children: React.ReactNode;
}

export function EditorProvider({ initialBlocks, onChange, customBlockRenderers, mentionPages, children }: EditorProviderProps) {
  const [state, rawDispatch] = useReducer(editorReducer, { blocks: initialBlocks });
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const renderers = customBlockRenderers || {};

  // --- Undo/Redo history ---
  const stateRef = useRef(state);
  stateRef.current = state;

  const historyRef = useRef<{
    past: Block[][];
    future: Block[][];
  }>({ past: [], future: [] });

  const batchRef = useRef(false);
  const contentDebounceRef = useRef({ time: 0, blockId: '' });

  const pushSnapshot = useCallback(() => {
    const h = historyRef.current;
    h.past.push(deepClone(stateRef.current.blocks));
    if (h.past.length > MAX_HISTORY) h.past.shift();
    h.future = [];
  }, []);

  const dispatch: React.Dispatch<EditorAction> = useCallback((action: EditorAction) => {
    const now = Date.now();
    const cd = contentDebounceRef.current;

    if (action.type === 'UPDATE_BLOCK_CONTENT') {
      // Debounce content edits: only push snapshot if >500ms or different block
      if (now - cd.time > CONTENT_DEBOUNCE_MS || cd.blockId !== action.id) {
        if (!batchRef.current) {
          pushSnapshot();
          batchRef.current = true;
          Promise.resolve().then(() => { batchRef.current = false; });
        }
        cd.time = now;
        cd.blockId = action.id;
      }
    } else if (action.type !== 'SET_BLOCKS') {
      // Structural change: always push (but only once per microtask batch)
      if (!batchRef.current) {
        pushSnapshot();
        batchRef.current = true;
        Promise.resolve().then(() => { batchRef.current = false; });
      }
      cd.time = 0;
      cd.blockId = '';
    }

    rawDispatch(action);
  }, [pushSnapshot]);

  const undo = useCallback(() => {
    const h = historyRef.current;
    if (h.past.length === 0) return;
    h.future.push(deepClone(stateRef.current.blocks));
    const prevBlocks = h.past.pop()!;
    rawDispatch({ type: 'SET_BLOCKS', blocks: prevBlocks });
    contentDebounceRef.current = { time: 0, blockId: '' };
  }, []);

  const redo = useCallback(() => {
    const h = historyRef.current;
    if (h.future.length === 0) return;
    h.past.push(deepClone(stateRef.current.blocks));
    const nextBlocks = h.future.pop()!;
    rawDispatch({ type: 'SET_BLOCKS', blocks: nextBlocks });
    contentDebounceRef.current = { time: 0, blockId: '' };
  }, []);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const openContextMenu = useCallback((blockId: string, x: number, y: number) => {
    setContextMenu({ blockId, x, y });
  }, []);
  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const [slashMenu, setSlashMenu] = useState<SlashMenuState | null>(null);
  const openSlashMenu = useCallback((blockId: string, x: number, y: number, mode: 'blocks' | 'ai' = 'blocks') => {
    setSlashMenu({ blockId, x, y, filter: '', mode });
  }, []);
  const updateSlashFilter = useCallback((filter: string) => {
    setSlashMenu(prev => prev ? { ...prev, filter } : null);
  }, []);
  const closeSlashMenu = useCallback(() => {
    setSlashMenu(null);
  }, []);

  const [formatToolbar, setFormatToolbar] = useState<FormatToolbarState | null>(null);
  const openFormatToolbar = useCallback((x: number, y: number, crossBlockSelection?: CrossBlockSelection) => {
    setFormatToolbar({ x, y, crossBlockSelection });
  }, []);
  const closeFormatToolbar = useCallback(() => {
    setFormatToolbar(null);
  }, []);

  const [mentionMenu, setMentionMenu] = useState<MentionMenuState | null>(null);
  const openMentionMenu = useCallback((blockId: string, x: number, y: number, triggerOffset: number) => {
    setMentionMenu({ blockId, x, y, filter: '', triggerOffset });
  }, []);
  const updateMentionFilter = useCallback((filter: string) => {
    setMentionMenu(prev => prev ? { ...prev, filter } : null);
  }, []);
  const closeMentionMenu = useCallback(() => {
    setMentionMenu(null);
  }, []);

  const [selectedBlockIds, setSelectedBlockIds] = useState<Set<string>>(new Set());
  const clearSelection = useCallback(() => {
    setSelectedBlockIds(new Set());
  }, []);

  useEffect(() => {
    onChangeRef.current?.(state.blocks);
  }, [state.blocks]);

  return (
    <EditorCtx.Provider value={{ state, dispatch, customBlockRenderers: renderers, contextMenu, openContextMenu, closeContextMenu, slashMenu, openSlashMenu, updateSlashFilter, closeSlashMenu, formatToolbar, openFormatToolbar, closeFormatToolbar, mentionMenu, openMentionMenu, updateMentionFilter, closeMentionMenu, mentionPages: mentionPages || [], selectedBlockIds, setSelectedBlockIds, clearSelection, undo, redo }}>
      {children}
    </EditorCtx.Provider>
  );
}

export type { EditorAction, CrossBlockSelection };
