/**
 * FormatToolbar - Floating toolbar for inline text formatting.
 *
 * Appears when user selects text (single or cross-block).
 * Supports: bold, italic, underline, strikethrough, code, link,
 * text color, background color, block type conversion, and AI actions.
 *
 * Cross-block formatting is complex because:
 * 1. contentEditable is disabled during selection (to allow cross-block selection)
 * 2. We must temporarily re-enable it per block to apply execCommand
 * 3. Selection must be restored after each operation
 */
import { useState, useRef, useEffect, useCallback, useMemo, useContext, type RefObject } from 'react';
import { useEditorContext } from './EditorContext';
import { rememberColor, TEXT_COLORS, BG_COLORS, COLOR_MAP, BG_COLOR_MAP, BG_COLOR_MAP_DARK } from './colors';
import { BLOCK_TYPES } from './ContextMenu';
import { AiToolbarPanel } from './AiToolbarPanel';
import { contentToText, splitContentAt, mergeContent } from './inline';
import type { InlineContent, TextStyle } from './types';
import type { CollaborationClient } from './collaboration';
import { commentSelectionInRoot, commentTargetForRange } from './rowTextCommentSelection';
import { RowCommentContext } from '../../components/database/rowCommentContext';
import {
  Bold,
  Italic,
  Underline,
  Strikethrough,
  Code2,
  Link2,
  MessageSquarePlus,
  Type,
  Sparkles,
  Highlighter,
  Baseline,
} from 'lucide-react';
import { useI18n } from '../../i18n';

const ICON = { size: 16, strokeWidth: 2 } as const;

function removeCodeStyle(styles: TextStyle): TextStyle {
  const next = { ...styles };
  delete next.code;
  return next;
}

function isSelectionFullyCode(content: InlineContent[]): boolean {
  let hasText = false;
  for (const item of content) {
    if (item.type !== 'text' || !item.text) continue;
    hasText = true;
    if (!item.styles.code) {
      return false;
    }
  }
  return hasText;
}

function toggleCodeInRange(
  content: InlineContent[],
  start: number,
  end: number,
  shouldRemove: boolean,
): InlineContent[] {
  const [before, tail] = splitContentAt(content, start);
  const [selected, after] = splitContentAt(tail, end - start);
  const toggled = selected.map((item) => {
    if (item.type !== 'text') return item;
    return shouldRemove
      ? { ...item, styles: removeCodeStyle(item.styles) }
      : { ...item, styles: { ...item.styles, code: true } };
  });
  return mergeContent(mergeContent(before, toggled), after);
}

/**
 * Finds the block element containing the given DOM node.
 *
 * Traverses up the DOM tree to find the closest ancestor with data-block-id.
 *
 * @param node - Any DOM node within a block
 * @returns The block Element, or null if not found
 */
function getBlockElement(node: Node): Element | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return el?.closest('[data-block-id]') || null;
}

/**
 * Calculates character offset from container start to the given position.
 *
 * Creates a range from container start to the given node/offset and
 * returns the string length (character count).
 *
 * @param container - The container element (usually contentEditable)
 * @param node - The target node
 * @param offset - The offset within the target node
 * @returns Character count from container start
 */
function getCharOffset(container: HTMLElement, node: Node, offset: number): number {
  try {
    const range = document.createRange();
    range.setStart(container, 0);
    range.setEnd(node, offset);
    return range.toString().length;
  } catch {
    return 0;
  }
}

/**
 * Sets a Range's start and end positions based on character offsets.
 *
 * Walks through all text nodes in the container using TreeWalker,
 * counting characters until reaching the target offsets.
 *
 * @param container - The container element to search within
 * @param range - The Range object to modify
 * @param start - Character offset for range start
 * @param end - Character offset for range end
 * @returns True if both positions were set successfully
 */
function setRangeAtCharOffset(
  container: HTMLElement,
  range: Range,
  start: number,
  end: number,
): boolean {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let count = 0;
  let startSet = false;
  let textNode: Text | null;
  while ((textNode = walker.nextNode() as Text | null)) {
    const len = textNode.length;
    if (!startSet && count + len >= start) {
      range.setStart(textNode, start - count);
      startSet = true;
    }
    if (startSet && count + len >= end) {
      range.setEnd(textNode, end - count);
      return true;
    }
    count += len;
  }
  if (!startSet) return false;
  range.setEnd(container, container.childNodes.length);
  return true;
}

/**
 * Returns ordered array of block IDs covered by the current selection.
 *
 * For single-block selection, returns array with one ID.
 * For cross-block selection, returns all block IDs from start to end.
 *
 * @returns Array of block ID strings, ordered by document position
 */
function getSelectedBlockIds(): string[] {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return [];
  const range = sel.getRangeAt(0);
  const startBlockEl = getBlockElement(range.startContainer);
  const endBlockEl = getBlockElement(range.endContainer);
  if (!startBlockEl) return [];
  if (!endBlockEl || startBlockEl === endBlockEl) {
    return [startBlockEl.getAttribute('data-block-id') || ''].filter(Boolean);
  }
  const blockList = startBlockEl.closest('.quilt-block-list');
  if (!blockList) return [];
  const allBlocks = Array.from(blockList.querySelectorAll(':scope > [data-block-id]'));
  const startIdx = allBlocks.indexOf(startBlockEl);
  const endIdx = allBlocks.indexOf(endBlockEl);
  if (startIdx === -1 || endIdx === -1) return [];
  const from = Math.min(startIdx, endIdx);
  const to = Math.max(startIdx, endIdx);
  return allBlocks
    .slice(from, to + 1)
    .map((el) => el.getAttribute('data-block-id') || '')
    .filter(Boolean);
}

/**
 * Checks if current selection spans multiple blocks.
 *
 * Compares the block elements containing the selection's start and end.
 *
 * @returns True if selection crosses block boundaries
 */
function isCrossBlock(): boolean {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  const a = getBlockElement(range.startContainer);
  const b = getBlockElement(range.endContainer);
  return !!(a && b && a !== b);
}

/**
 * Detects active formatting styles from current selection.
 *
 * Checks if ANY part of the selection contains each style,
 * not just if the entire selection has the style.
 *
 * @returns Object with boolean flags for each active style
 */
function detectActiveStyles(): {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  code: boolean;
} {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) {
    return { bold: false, italic: false, underline: false, strikethrough: false, code: false };
  }

  const range = sel.getRangeAt(0);
  const container = range.commonAncestorContainer;

  // Get the common ancestor element
  const rootEl =
    container.nodeType === Node.ELEMENT_NODE ? (container as HTMLElement) : container.parentElement;

  if (!rootEl) {
    return { bold: false, italic: false, underline: false, strikethrough: false, code: false };
  }

  // Check styles by looking for styled elements within selection
  let bold = false,
    italic = false,
    underline = false,
    strikethrough = false,
    code = false;

  // Helper to check if element or its ancestors have a style
  const checkNode = (node: Node) => {
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
    if (!el) return;

    // Check for bold
    if (
      el.closest('b, strong') ||
      el.style?.fontWeight === 'bold' ||
      parseInt(el.style?.fontWeight || '0') >= 700
    ) {
      bold = true;
    }
    // Check for italic
    if (el.closest('i, em') || el.style?.fontStyle === 'italic') {
      italic = true;
    }
    // Check for underline
    if (el.closest('u') || el.style?.textDecoration?.includes('underline')) {
      underline = true;
    }
    // Check for strikethrough
    if (el.closest('s, strike, del') || el.style?.textDecoration?.includes('line-through')) {
      strikethrough = true;
    }
    // Check for code
    if (el.closest('code')) {
      code = true;
    }
  };

  // Walk through all nodes in the selection
  if (range.collapsed) {
    // Cursor only - check current position
    checkNode(range.startContainer);
  } else {
    // Selection - walk through nodes
    const walker = document.createTreeWalker(
      rootEl,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
      {
        acceptNode: (node) => {
          return range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
      },
    );

    let node: Node | null = walker.currentNode;
    while (node) {
      if (range.intersectsNode(node)) {
        checkNode(node);
      }
      node = walker.nextNode();
    }
  }

  return { bold, italic, underline, strikethrough, code };
}

export function FormatToolbar({ editorRef, collaboration }: {
  editorRef: RefObject<HTMLElement | null>;
  collaboration?: CollaborationClient;
}) {
  const { t } = useI18n();
  const { outline, formatToolbar, closeFormatToolbar, dispatch } = useEditorContext();
  const comments = useContext(RowCommentContext);
  const canComment = comments?.canComment === true;
  const [commentTarget, setCommentTarget] = useState<ReturnType<typeof commentTargetForRange>>();
  const [dropdown, setDropdown] = useState<'type' | 'textColor' | 'bgColor' | null>(null);
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [showTooltips, setShowTooltips] = useState(false);
  const [activeStyles, setActiveStyles] = useState({
    bold: false,
    italic: false,
    underline: false,
    strikethrough: false,
    code: false,
  });
  const toolbarRef = useRef<HTMLDivElement>(null);
  const savedSelRef = useRef<{
    text: string;
    blockIds: string[];
    startBlockId?: string;
    endBlockId?: string;
    startCharOffset?: number;
    endCharOffset?: number;
  } | null>(null);
  const readyRef = useRef(false);

  useEffect(() => {
    const root = editorRef.current;
    if (!root || !formatToolbar || !canComment) {
      setCommentTarget(undefined);
      return;
    }
    const capture = () => {
      const range = commentSelectionInRoot(root);
      setCommentTarget(range && !range.collapsed ? commentTargetForRange(range, root, collaboration) : undefined);
    };
    capture();
    document.addEventListener('selectionchange', capture);
    return () => document.removeEventListener('selectionchange', capture);
  }, [editorRef, collaboration, formatToolbar, canComment]);

  // Get current background color map based on theme
  const currentBgColorMap = useMemo(() => {
    const isDark =
      document.documentElement.getAttribute('data-theme') === 'dark' ||
      document.body.getAttribute('data-theme') === 'dark';
    return isDark ? BG_COLOR_MAP_DARK : BG_COLOR_MAP;
  }, [formatToolbar]); // Re-check when toolbar opens

  // Track if we've initialized for current toolbar session
  const initializedRef = useRef(false);

  // Reset state when toolbar opens/closes
  useEffect(() => {
    if (formatToolbar) {
      // Only initialize once per toolbar session
      if (!initializedRef.current) {
        initializedRef.current = true;
        setDropdown(null);
        setShowAiPanel(false);
        setShowTooltips(false);
        const sel = window.getSelection();
        const text = sel?.toString().trim() || '';

        // Use crossBlockSelection from formatToolbar if available
        const cbs = formatToolbar.crossBlockSelection;
        if (cbs) {
          savedSelRef.current = {
            text,
            blockIds: cbs.blockIds,
            startBlockId: cbs.startBlockId,
            endBlockId: cbs.endBlockId,
            startCharOffset: cbs.startCharOffset,
            endCharOffset: cbs.endCharOffset,
          };
        } else {
          const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
          const startBlockEl = range ? getBlockElement(range.startContainer) : null;
          const endBlockEl = range ? getBlockElement(range.endContainer) : null;
          const startEditable = startBlockEl?.querySelector(
            '[contenteditable]',
          ) as HTMLElement | null;
          const endEditable = endBlockEl?.querySelector('[contenteditable]') as HTMLElement | null;

          savedSelRef.current = {
            text,
            blockIds: getSelectedBlockIds(),
            startBlockId: startBlockEl?.getAttribute('data-block-id') || undefined,
            endBlockId: endBlockEl?.getAttribute('data-block-id') || undefined,
            startCharOffset:
              range && startEditable
                ? getCharOffset(startEditable, range.startContainer, range.startOffset)
                : undefined,
            endCharOffset:
              range && endEditable
                ? getCharOffset(endEditable, range.endContainer, range.endOffset)
                : undefined,
          };
        }

        readyRef.current = false;
        setTimeout(() => {
          readyRef.current = true;
        }, 200);

        // Detect active styles from selection
        setActiveStyles(detectActiveStyles());
      }
    } else {
      // Toolbar closed - reset for next session
      initializedRef.current = false;
      readyRef.current = false;
      savedSelRef.current = null;
      setShowAiPanel(false);
      setShowTooltips(true);
      setActiveStyles({
        bold: false,
        italic: false,
        underline: false,
        strikethrough: false,
        code: false,
      });
    }
  }, [formatToolbar]);

  // Typing right after selection should keep tooltips hidden until mouse moves on toolbar.
  useEffect(() => {
    if (!formatToolbar) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      setShowTooltips(false);
      const target = event.target;
      if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented && commentTarget?.textAnchor &&
        !showAiPanel && !document.querySelector('dialog[open]') &&
        (target === document.body || (target instanceof Node && editorRef.current?.contains(target)))) {
        event.preventDefault();
        closeFormatToolbar();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [formatToolbar, commentTarget, editorRef, showAiPanel, closeFormatToolbar]);

  // Close on outside mousedown - but not when AI panel is open (it handles its own)
  useEffect(() => {
    if (!formatToolbar || showAiPanel) return;
    const handler = (e: MouseEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        closeFormatToolbar();
      }
    };
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', handler);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', handler);
    };
  }, [formatToolbar, closeFormatToolbar, showAiPanel]);

  /**
   * Restores cross-block selection from saved character offsets.
   *
   * After applying formatting, the browser selection is lost. This function
   * recreates the selection using saved block IDs and character offsets.
   * Uses TreeWalker to find the correct text nodes at each offset.
   */
  const restoreSelection = useCallback(() => {
    const saved = savedSelRef.current;
    if (!saved || saved.blockIds.length <= 1 || !saved.startBlockId || !saved.endBlockId) return;

    const sel = window.getSelection();
    if (!sel) return;

    const startBlockEl = document.querySelector(`[data-block-id="${saved.startBlockId}"]`);
    const endBlockEl = document.querySelector(`[data-block-id="${saved.endBlockId}"]`);
    if (!startBlockEl || !endBlockEl) return;

    const startEditable = startBlockEl.querySelector('[contenteditable]') as HTMLElement;
    const endEditable = endBlockEl.querySelector('[contenteditable]') as HTMLElement;
    if (!startEditable || !endEditable) return;

    try {
      // Set start position
      const startWalker = document.createTreeWalker(startEditable, NodeFilter.SHOW_TEXT);
      let startCount = 0;
      let startNode: Text | null = null;
      let startOffset = 0;
      let textNode: Text | null;
      while ((textNode = startWalker.nextNode() as Text | null)) {
        if (startCount + textNode.length >= (saved.startCharOffset || 0)) {
          startNode = textNode;
          startOffset = (saved.startCharOffset || 0) - startCount;
          break;
        }
        startCount += textNode.length;
      }

      // Set end position
      const endWalker = document.createTreeWalker(endEditable, NodeFilter.SHOW_TEXT);
      let endCount = 0;
      let endNode: Text | null = null;
      let endOffset = 0;
      while ((textNode = endWalker.nextNode() as Text | null)) {
        if (endCount + textNode.length >= (saved.endCharOffset || 0)) {
          endNode = textNode;
          endOffset = (saved.endCharOffset || 0) - endCount;
          break;
        }
        endCount += textNode.length;
      }

      if (startNode && endNode) {
        // Use setBaseAndExtent for cross-block selection (works better with disabled contentEditables)
        sel.setBaseAndExtent(startNode, startOffset, endNode, endOffset);
      }
    } catch (e) {
      console.error('Failed to restore selection:', e);
    }
  }, []);

  /**
   * Checks if a formatting command is active for all text in the selection.
   *
   * Used to determine toggle behavior for cross-block formatting:
   * - If ALL selected text has the format, clicking will REMOVE it
   * - If ANY selected text lacks the format, clicking will APPLY it
   *
   * Temporarily enables contentEditable on each block to use queryCommandState.
   *
   * @param cmd - The execCommand name (e.g., 'bold', 'italic')
   * @param blocks - Array of block elements
   * @param startIdx - Index of first selected block
   * @param endIdx - Index of last selected block
   * @param startOffset - Character offset in first block
   * @param endOffset - Character offset in last block
   * @returns True if all selected text has the formatting
   */
  const checkAllHaveFormat = useCallback(
    (
      cmd: string,
      blocks: Element[],
      startIdx: number,
      endIdx: number,
      startOffset: number,
      endOffset: number,
    ): boolean => {
      const sel = window.getSelection();
      if (!sel) return false;

      for (let i = startIdx; i <= endIdx; i++) {
        const editable = blocks[i].querySelector('[contenteditable]') as HTMLElement;
        if (!editable) continue;

        // Temporarily enable contentEditable for queryCommandState to work
        const wasDisabled = editable.getAttribute('contenteditable') === 'false';
        if (wasDisabled) {
          editable.setAttribute('contenteditable', 'true');
        }

        // finally guarantees the disabled state is put back on every exit path,
        // including a thrown queryCommandState / Range error.
        try {
          editable.focus();
          const r = document.createRange();

          if (i === startIdx) {
            const totalLen = editable.textContent?.length || 0;
            if (
              !setRangeAtCharOffset(editable, r, startOffset, i === endIdx ? endOffset : totalLen)
            ) {
              continue;
            }
          } else if (i === endIdx) {
            if (!setRangeAtCharOffset(editable, r, 0, endOffset)) {
              continue;
            }
          } else {
            r.selectNodeContents(editable);
          }

          sel.removeAllRanges();
          sel.addRange(r);

          // If any part doesn't have the format, return false
          if (!document.queryCommandState(cmd)) {
            return false;
          }
        } finally {
          // Restore disabled state
          if (wasDisabled) {
            editable.setAttribute('contenteditable', 'false');
          }
        }
      }
      return true;
    },
    [],
  );

  /**
   * Applies formatting via execCommand, handling both single and cross-block selections.
   *
   * For cross-block selections:
   * 1. Iterates through each selected block
   * 2. Temporarily enables contentEditable (required for execCommand)
   * 3. Sets the correct range portion for that block
   * 4. Executes the command
   * 5. Restores contentEditable state
   * 6. Restores the original selection
   *
   * Toggle commands (bold, italic, underline, strikeThrough) check all blocks first
   * to ensure consistent behavior - if all have the format, remove it; otherwise apply.
   *
   * @param cmd - The execCommand name (e.g., 'bold', 'foreColor', 'hiliteColor')
   * @param val - Optional value for the command (e.g., color hex code)
   */
  const execFormat = useCallback(
    (cmd: string, val?: string) => {
      const saved = savedSelRef.current;

      // Check if we have saved cross-block selection
      if (saved && saved.blockIds.length > 1 && saved.startBlockId && saved.endBlockId) {
        const sel = window.getSelection();
        if (!sel) return;

        const blockList = document.querySelector('.quilt-block-list');
        if (!blockList) return;

        const allBlocks = Array.from(blockList.querySelectorAll(':scope > [data-block-id]'));
        const startIdx = allBlocks.findIndex(
          (el) => el.getAttribute('data-block-id') === saved.startBlockId,
        );
        const endIdx = allBlocks.findIndex(
          (el) => el.getAttribute('data-block-id') === saved.endBlockId,
        );
        if (startIdx === -1 || endIdx === -1) return;

        const from = Math.min(startIdx, endIdx);
        const to = Math.max(startIdx, endIdx);

        // Determine if selection was made upward (end block is above start block)
        const isUpward = endIdx < startIdx;
        // Get the correct offsets based on direction
        const firstBlockOffset = isUpward ? saved.endCharOffset || 0 : saved.startCharOffset || 0;
        const lastBlockOffset = isUpward ? saved.startCharOffset || 0 : saved.endCharOffset || 0;

        // For toggle commands (bold, italic, underline, strikeThrough), check if all have the format
        const toggleCommands = ['bold', 'italic', 'underline', 'strikeThrough'];
        let shouldApply = true;
        if (toggleCommands.includes(cmd)) {
          const allHaveFormat = checkAllHaveFormat(
            cmd,
            allBlocks,
            from,
            to,
            firstBlockOffset,
            lastBlockOffset,
          );
          shouldApply = !allHaveFormat; // If all have it, we want to remove; if not all, we want to apply
        }

        // The outer finally guarantees the selection is restored even if one of
        // the execCommand iterations throws, so the toolbar never strands the
        // blocks it flipped.
        try {
          for (let i = from; i <= to; i++) {
            const editable = allBlocks[i].querySelector('[contenteditable]') as HTMLElement;
            if (!editable) continue;

            // Temporarily enable contentEditable for execCommand to work
            const wasDisabled = editable.getAttribute('contenteditable') === 'false';
            if (wasDisabled) {
              editable.setAttribute('contenteditable', 'true');
            }

            try {
              editable.focus();
              const r = document.createRange();

              if (i === from) {
                const totalLen = editable.textContent?.length || 0;
                if (
                  !setRangeAtCharOffset(
                    editable,
                    r,
                    firstBlockOffset,
                    i === to ? lastBlockOffset : totalLen,
                  )
                ) {
                  continue;
                }
              } else if (i === to) {
                if (!setRangeAtCharOffset(editable, r, 0, lastBlockOffset)) {
                  continue;
                }
              } else {
                r.selectNodeContents(editable);
              }

              sel.removeAllRanges();
              sel.addRange(r);

              // For toggle commands, check current state and only execute if needed
              if (toggleCommands.includes(cmd)) {
                const hasFormat = document.queryCommandState(cmd);
                if (shouldApply && !hasFormat) {
                  document.execCommand(cmd, false, val);
                } else if (!shouldApply && hasFormat) {
                  document.execCommand(cmd, false, val);
                }
              } else {
                document.execCommand(cmd, false, val);
              }
            } finally {
              // Restore disabled state
              if (wasDisabled) {
                editable.setAttribute('contenteditable', 'false');
              }
            }
          }
        } finally {
          // Restore selection after applying format
          restoreSelection();
        }
        return;
      }

      // Single block or fallback to live selection
      if (!isCrossBlock()) {
        document.execCommand(cmd, false, val);
        return;
      }

      // Live cross-block selection (shouldn't normally reach here now)
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);

      const startBlockEl = getBlockElement(range.startContainer);
      const endBlockEl = getBlockElement(range.endContainer);
      if (!startBlockEl || !endBlockEl) return;

      const blockList = startBlockEl.closest('.quilt-block-list');
      if (!blockList) return;
      const allBlocks = Array.from(blockList.querySelectorAll(':scope > [data-block-id]'));
      const startIdx = allBlocks.indexOf(startBlockEl);
      const endIdx = allBlocks.indexOf(endBlockEl);
      if (startIdx === -1 || endIdx === -1) return;
      const from = Math.min(startIdx, endIdx);
      const to = Math.max(startIdx, endIdx);

      // Save character offsets before modifying DOM
      const startEditable = startBlockEl.querySelector('[contenteditable]') as HTMLElement;
      const endEditable = endBlockEl.querySelector('[contenteditable]') as HTMLElement;
      const startCharOff = startEditable
        ? getCharOffset(startEditable, range.startContainer, range.startOffset)
        : 0;
      const endCharOff = endEditable
        ? getCharOffset(endEditable, range.endContainer, range.endOffset)
        : 0;

      for (let i = from; i <= to; i++) {
        const editable = allBlocks[i].querySelector('[contenteditable]') as HTMLElement;
        if (!editable) continue;

        editable.focus();
        const r = document.createRange();

        if (i === from) {
          const totalLen = editable.textContent?.length || 0;
          if (!setRangeAtCharOffset(editable, r, startCharOff, totalLen)) continue;
        } else if (i === to) {
          if (!setRangeAtCharOffset(editable, r, 0, endCharOff)) continue;
        } else {
          r.selectNodeContents(editable);
        }

        sel.removeAllRanges();
        sel.addRange(r);
        document.execCommand(cmd, false, val);
      }
    },
    [restoreSelection, checkAllHaveFormat],
  );

  const execInlineCode = useCallback(() => {
    const saved = savedSelRef.current;
    if (!saved?.startBlockId || !saved?.endBlockId) return;

    const startIdx = outline.blocks.findIndex((block) => block.id === saved.startBlockId);
    const endIdx = outline.blocks.findIndex((block) => block.id === saved.endBlockId);
    if (startIdx === -1 || endIdx === -1) return;

    const from = Math.min(startIdx, endIdx);
    const to = Math.max(startIdx, endIdx);
    const ranges: { id: string; content: InlineContent[]; start: number; end: number }[] = [];

    for (let i = from; i <= to; i++) {
      const block = outline.blocks[i];
      const start = i === from ? saved.startCharOffset || 0 : 0;
      const end = i === to ? saved.endCharOffset || 0 : contentToText(block.content).length;
      if (end <= start) continue;
      ranges.push({ id: block.id, content: block.content, start, end });
    }

    if (ranges.length === 0) return;

    const shouldRemove = ranges.every((range) => {
      const [, tail] = splitContentAt(range.content, range.start);
      const [selected] = splitContentAt(tail, range.end - range.start);
      return isSelectionFullyCode(selected);
    });

    for (const range of ranges) {
      dispatch({
        type: 'UPDATE_BLOCK_CONTENT',
        id: range.id,
        content: toggleCodeInRange(range.content, range.start, range.end, shouldRemove),
      });
    }
    setActiveStyles((prev) => ({ ...prev, code: !shouldRemove }));
  }, [outline.blocks, dispatch]);

  /**
   * Gets the ID of the first selected block.
   *
   * Checks saved selection first, falls back to current browser selection.
   *
   * @returns Block ID string or null if none found
   */
  const getBlockId = useCallback((): string | null => {
    const ids = savedSelRef.current?.blockIds;
    if (ids && ids.length > 0) return ids[0];
    const sel = window.getSelection();
    const node = sel?.anchorNode;
    if (!node) return null;
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    return el?.closest('[data-block-id]')?.getAttribute('data-block-id') || null;
  }, []);

  /**
   * Converts selected blocks to a different block type.
   *
   * Dispatches TURN_INTO action for all selected blocks.
   *
   * @param type - Target block type (e.g., 'heading', 'bulletListItem')
   * @param props - Optional props for the new block type (e.g., { level: 2 })
   */
  const handleTurnInto = useCallback(
    (type: (typeof BLOCK_TYPES)[number]['type'], props?: Record<string, any>) => {
      const ids = savedSelRef.current?.blockIds || [];
      if (ids.length > 0) {
        for (const id of ids) {
          dispatch({ type: 'TURN_INTO', id, blockType: type, props });
        }
      } else {
        const blockId = getBlockId();
        if (blockId) dispatch({ type: 'TURN_INTO', id: blockId, blockType: type, props });
      }
      setDropdown(null);
    },
    [dispatch, getBlockId],
  );

  /**
   * Applies text color to selected text.
   *
   * Uses execCommand 'foreColor'. For 'default', removes formatting instead.
   *
   * @param color - Color name from COLOR_MAP or hex value
   */
  const handleTextColor = useCallback(
    (color: string) => {
      rememberColor('textColor', color);
      const hex = COLOR_MAP[color] || color;
      if (color === 'default') {
        execFormat('removeFormat');
      } else {
        execFormat('foreColor', hex);
      }
      setDropdown(null);
    },
    [execFormat],
  );

  /**
   * Applies background/highlight color to selected text.
   *
   * Uses execCommand 'hiliteColor'. Theme-aware colors from BG_COLOR_MAP.
   *
   * @param color - Color name from BG_COLOR_MAP or rgba value
   */
  const handleBgColor = useCallback(
    (color: string) => {
      rememberColor('backgroundColor', color);
      const hex = currentBgColorMap[color] || color;
      if (color === 'default') {
        execFormat('hiliteColor', 'transparent');
      } else {
        execFormat('hiliteColor', hex);
      }
      setDropdown(null);
    },
    [execFormat, currentBgColorMap],
  );

  /**
   * Toggles link on selected text.
   *
   * If cursor is inside a link, removes it (unlink).
   * Otherwise, prompts for URL and creates link with security attributes.
   */
  const handleLink = useCallback(() => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const parentLink = sel.anchorNode?.parentElement?.closest('a');
      if (parentLink) {
        document.execCommand('unlink');
        return;
      }
    }
    const url = prompt('URL:');
    if (url) {
      document.execCommand('createLink', false, url);
      const editable = document.querySelector('[data-block-id] [contenteditable]');
      editable?.querySelectorAll('a:not(.quilt-inline-link)').forEach((a) => {
        a.classList.add('quilt-inline-link');
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener');
      });
    }
  }, []);

  /**
   * Opens AI panel.
   */
  const handleOpenAiPanel = useCallback(() => {
    setDropdown(null);
    setShowAiPanel(true);
  }, []);

  /**
   * Handles AI panel close.
   */
  const handleCloseAiPanel = useCallback(() => {
    setShowAiPanel(false);
    closeFormatToolbar();
  }, [closeFormatToolbar]);

  if (!formatToolbar) return null;
  const { x, y } = formatToolbar;

  // Show AI panel
  if (showAiPanel) {
    const saved = savedSelRef.current;
    return (
      <AiToolbarPanel
        x={x}
        y={y}
        selectedText={saved?.text || ''}
        blockIds={saved?.blockIds || []}
        onClose={handleCloseAiPanel}
      />
    );
  }

  return (
    <div
      ref={toolbarRef}
      className={`quilt-format-toolbar${showTooltips ? '' : ' tooltips-hidden'}`}
      style={{ top: y, left: x }}
      onMouseDown={(e) => {
        e.preventDefault();
        setShowTooltips(false);
      }}
      onMouseMove={() => {
        if (!showTooltips) setShowTooltips(true);
      }}
      onMouseUp={(e) => e.stopPropagation()}
    >
      {/* Type dropdown */}
      <div className="quilt-format-btn-wrapper">
        <button
          className={`quilt-format-btn${dropdown === 'type' ? ' active' : ''}`}
          data-tooltip={t('format.blockType')}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => {
            if (readyRef.current) setDropdown('type');
          }}
        >
          <Type {...ICON} />
        </button>
        {dropdown === 'type' && (
          <div className="quilt-format-dropdown">
            {BLOCK_TYPES.map((item) => (
              <div
                key={item.labelKey}
                className="quilt-format-dropdown-item"
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleTurnInto(item.type, item.props);
                }}
              >
                {item.icon}
                <span>{t(item.labelKey)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="quilt-format-separator" />

      {/* Bold */}
      <button
        className={`quilt-format-btn${activeStyles.bold ? ' active' : ''}`}
        data-tooltip={t('format.bold')}
        onMouseDown={(e) => {
          e.preventDefault();
          execFormat('bold');
          setActiveStyles((s) => ({ ...s, bold: !s.bold }));
        }}
        onMouseEnter={() => setDropdown(null)}
      >
        <Bold {...ICON} />
      </button>
      {/* Italic */}
      <button
        className={`quilt-format-btn${activeStyles.italic ? ' active' : ''}`}
        data-tooltip={t('format.italic')}
        onMouseDown={(e) => {
          e.preventDefault();
          execFormat('italic');
          setActiveStyles((s) => ({ ...s, italic: !s.italic }));
        }}
        onMouseEnter={() => setDropdown(null)}
      >
        <Italic {...ICON} />
      </button>
      {/* Underline */}
      <button
        className={`quilt-format-btn${activeStyles.underline ? ' active' : ''}`}
        data-tooltip={t('format.underline')}
        onMouseDown={(e) => {
          e.preventDefault();
          execFormat('underline');
          setActiveStyles((s) => ({ ...s, underline: !s.underline }));
        }}
        onMouseEnter={() => setDropdown(null)}
      >
        <Underline {...ICON} />
      </button>
      {/* Strikethrough */}
      <button
        className={`quilt-format-btn${activeStyles.strikethrough ? ' active' : ''}`}
        data-tooltip={t('format.strikethrough')}
        onMouseDown={(e) => {
          e.preventDefault();
          execFormat('strikeThrough');
          setActiveStyles((s) => ({ ...s, strikethrough: !s.strikethrough }));
        }}
        onMouseEnter={() => setDropdown(null)}
      >
        <Strikethrough {...ICON} />
      </button>
      {/* Code */}
      <button
        className={`quilt-format-btn${activeStyles.code ? ' active' : ''}`}
        data-tooltip={t('format.code')}
        onMouseDown={(e) => {
          e.preventDefault();
          execInlineCode();
        }}
        onMouseEnter={() => setDropdown(null)}
      >
        <Code2 {...ICON} />
      </button>

      <div className="quilt-format-separator" />

      {/* Link */}
      <button
        className="quilt-format-btn"
        data-tooltip={t('format.link')}
        onMouseDown={(e) => {
          e.preventDefault();
          handleLink();
        }}
        onMouseEnter={() => setDropdown(null)}
      >
        <Link2 {...ICON} />
      </button>
      {comments?.canComment && commentTarget?.textAnchor && (
        <button
          type="button"
          className="quilt-format-btn"
          data-row-text-comment-action=""
          data-tooltip={t('comments.selectionAction')}
          aria-label={t('comments.selectionAction')}
          aria-keyshortcuts="Control+Shift+M Meta+Shift+M"
          onMouseEnter={() => setDropdown(null)}
          onClick={() => {
            const root = editorRef.current;
            const range = root ? commentSelectionInRoot(root) : undefined;
            const target = root && range && !range.collapsed
              ? commentTargetForRange(range, root, collaboration) : commentTarget;
            closeFormatToolbar();
            if (target?.textAnchor) comments.open(target.blockId, target.textAnchor);
          }}
        >
          <MessageSquarePlus {...ICON} aria-hidden="true" />
        </button>
      )}

      <div className="quilt-format-separator" />

      {/* Text color */}
      <div className="quilt-format-btn-wrapper">
        <button
          className={`quilt-format-btn${dropdown === 'textColor' ? ' active' : ''}`}
          data-tooltip={t('format.textColor')}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => {
            if (readyRef.current) setDropdown('textColor');
          }}
        >
          <Baseline {...ICON} />
        </button>
        {dropdown === 'textColor' && (
          <div className="quilt-format-dropdown quilt-format-color-dropdown">
            {TEXT_COLORS.map((c) => (
              <div
                key={c.value}
                className="quilt-format-dropdown-item"
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleTextColor(c.value);
                }}
              >
                <span className="quilt-color-swatch" style={{ color: COLOR_MAP[c.value] }}>
                  A
                </span>
                <span>{t(c.labelKey)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      {/* Background color */}
      <div className="quilt-format-btn-wrapper">
        <button
          className={`quilt-format-btn${dropdown === 'bgColor' ? ' active' : ''}`}
          data-tooltip={t('format.backgroundColor')}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => {
            if (readyRef.current) setDropdown('bgColor');
          }}
        >
          <Highlighter {...ICON} />
        </button>
        {dropdown === 'bgColor' && (
          <div className="quilt-format-dropdown quilt-format-color-dropdown">
            {BG_COLORS.map((c) => (
              <div
                key={c.value}
                className="quilt-format-dropdown-item"
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleBgColor(c.value);
                }}
              >
                <span
                  className="quilt-color-swatch-bg"
                  style={{
                    background: currentBgColorMap[c.value],
                    border: c.value === 'default' ? '1px solid var(--border-color, #ddd)' : 'none',
                  }}
                />
                <span>{t(c.labelKey)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="quilt-format-separator" />

      {/* AI */}
      <button
        className="quilt-format-btn"
        data-tooltip={t('format.askAi')}
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onClick={handleOpenAiPanel}
        onMouseEnter={() => setDropdown(null)}
      >
        <Sparkles {...ICON} />
      </button>
    </div>
  );
}
