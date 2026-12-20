/**
 * EditableContent - A contentEditable wrapper with bidirectional sync.
 *
 * This component manages the complexity of keeping React state in sync with
 * browser's contentEditable DOM. It uses a two-way binding approach:
 *
 * 1. State → DOM: When `content` prop changes externally, renderContentToDOM()
 *    rebuilds the DOM while preserving cursor position.
 *
 * 2. DOM → State: When user edits, parseContentFromDOM() extracts structured
 *    InlineContent from the browser's DOM (handles execCommand results, paste, etc.)
 *
 * Comparing the structured content avoids redundant DOM writes after local edits.
 */
import { useRef, useLayoutEffect, useCallback } from 'react';
import type { InlineContent, TextStyle } from './types';
import { contentToText, inlineCodeRuns, mentionText } from './inline';
import katex from 'katex';

/**
 * Props for EditableContent component.
 *
 * @property content - Array of InlineContent items representing the block's text and formatting
 * @property onChange - Callback fired when content changes due to user editing
 * @property onKeyDown - Optional keyboard event handler for custom key bindings
 * @property onPasteMultiline - Optional callback for handling multi-line paste (creates new blocks)
 * @property placeholder - Placeholder text shown when content is empty
 * @property tag - HTML tag to render ('div' for most blocks, 'pre' for code blocks)
 * @property className - Additional CSS classes
 */
interface Props {
  content: InlineContent[];
  onChange: (content: InlineContent[]) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
  placeholder?: string;
  tag?: 'div' | 'pre';
  className?: string;
}

function applyInlineCode(el: HTMLElement, inserted: string) {
  const selection = window.getSelection();
  if (!selection?.isCollapsed || !(selection.focusNode instanceof Text)) return;
  let node = selection.focusNode;
  if (!el.contains(node) || node.parentElement?.closest('a, [contenteditable="false"]')) return;

  // Chromium may place the first character after a code run inside its last text node.
  const codeParent = node.parentElement?.closest('code');
  if (codeParent) {
    if (selection.focusOffset !== node.length || node.length <= inserted.length ||
        node !== codeParent.lastChild) return;
    node = node.splitText(node.length - inserted.length);
    codeParent.after(node);
    selection.collapse(node, node.length);
  }

  if (!inserted.includes('`')) return;
  const end = selection.focusOffset;
  const runs = inlineCodeRuns(node.data.slice(0, end), end - inserted.length);
  if (!runs.some(run => run.styles.code)) return;

  // Only replace the active text node, leaving surrounding marks and mentions intact.
  const tail = node.splitText(end);
  const fragment = document.createDocumentFragment();
  for (const run of runs) {
    if (!run.styles.code) {
      fragment.append(run.text);
      continue;
    }
    const code = document.createElement('code');
    code.className = 'quilt-inline-code';
    code.textContent = run.text;
    fragment.append(code);
  }
  node.replaceWith(fragment);
  selection.collapse(tail, 0);
}

export function EditableContent({
  content,
  onChange,
  onKeyDown,
  onPasteMultiline,
  placeholder,
  tag = 'div',
  className,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const contentRef = useRef(content);
  contentRef.current = content;

  // Render content to DOM when content changes from outside
  useLayoutEffect(() => {
    if (!ref.current || isComposingRef.current) return;
    const el = ref.current;
    const currentContent = parseContentFromDOM(el);
    if (!contentEqual(currentContent, content)) {
      renderContentToDOM(el, content);
    }
  }, [content]);

  /**
   * Extracts content from DOM and updates React state.
   * A matching state echo leaves the browser's DOM intact.
   */
  const syncFromDOM = useCallback(() => {
    if (!ref.current) return;
    const parsed = parseContentFromDOM(ref.current);
    onChange(parsed);
  }, [onChange]);

  /**
   * Handles native input events from contentEditable.
   * Skips sync during IME composition to avoid breaking CJK input.
   */
  const handleInput = useCallback((event: React.FormEvent<HTMLElement>) => {
    const input = event.nativeEvent as InputEvent;
    if (isComposingRef.current || input.isComposing) return;
    if (tag !== 'pre' && input.inputType === 'insertText' && input.data)
      applyInlineCode(event.currentTarget, input.data);
    syncFromDOM();
  }, [syncFromDOM, tag]);

  /**
   * Marks the start of IME composition (CJK input).
   * Prevents syncFromDOM during composition to avoid breaking input.
   */
  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  /**
   * Marks the end of IME composition and syncs the final result.
   */
  const handleCompositionEnd = useCallback((event: React.CompositionEvent<HTMLElement>) => {
    isComposingRef.current = false;
    if (tag !== 'pre' && event.data) applyInlineCode(event.currentTarget, event.data);
    syncFromDOM();
  }, [syncFromDOM, tag]);

  /**
   * Handles keyboard shortcuts for inline formatting.
   *
   * Supported shortcuts:
   * - Ctrl/Cmd+B: Bold
   * - Ctrl/Cmd+I: Italic
   * - Ctrl/Cmd+U: Underline
   * - Ctrl/Cmd+E: Inline code
   * - Ctrl/Cmd+K: Link
   * - Ctrl/Cmd+Shift+S: Strikethrough
   *
   * @param e - React keyboard event
   */
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        if (e.key === 'b') {
          e.preventDefault();
          document.execCommand('bold', false);
          syncFromDOM();
          return;
        }
        if (e.key === 'i') {
          e.preventDefault();
          document.execCommand('italic', false);
          syncFromDOM();
          return;
        }
        if (e.key === 'e') {
          e.preventDefault();
          toggleInlineCode();
          return;
        }
        if (e.key === 'u') {
          e.preventDefault();
          document.execCommand('underline', false);
          syncFromDOM();
          return;
        }
        if (e.key === 'k') {
          const selection = window.getSelection();
          // With only a caret, let the workspace search shortcut run.
          if (!selection?.rangeCount || (selection.isCollapsed &&
              !selection.anchorNode?.parentElement?.closest('a'))) return;
          e.preventDefault();
          toggleLink();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey) {
        if (e.key === 'S' || e.key === 's') {
          e.preventDefault();
          document.execCommand('strikeThrough', false);
          syncFromDOM();
          return;
        }
      }

      onKeyDown?.(e);
    },
    [onKeyDown, syncFromDOM],
  );

  /**
   * Toggles inline code formatting on the current selection.
   *
   * If selection is inside a <code> element, removes the code formatting.
   * Otherwise, wraps the selected text in a <code> element.
   * Does nothing if selection is collapsed (no text selected).
   */
  const toggleInlineCode = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !ref.current) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) return;

    const selectedText = range.toString();
    const parentCode = range.startContainer.parentElement?.closest('code');
    if (parentCode && ref.current.contains(parentCode)) {
      // Remove code: replace <code> with <span>
      const span = document.createElement('span');
      span.textContent = parentCode.textContent;
      parentCode.replaceWith(span);
    } else {
      // Wrap in code
      range.deleteContents();
      const code = document.createElement('code');
      code.className = 'quilt-inline-code';
      code.textContent = selectedText;
      range.insertNode(code);
      // Move cursor after code
      range.setStartAfter(code);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    syncFromDOM();
  }, [syncFromDOM]);

  /**
   * Toggles link on the current selection.
   *
   * If cursor is inside an existing link, removes the link.
   * Otherwise, prompts user for URL and wraps selection in <a> tag.
   * Adds security attributes (target="_blank", rel="noopener") to new links.
   */
  const toggleLink = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !ref.current) return;
    const range = sel.getRangeAt(0);

    const parentLink = range.startContainer.parentElement?.closest('a');
    if (parentLink && ref.current.contains(parentLink)) {
      // Remove link: unwrap <a>
      const span = document.createElement('span');
      span.textContent = parentLink.textContent;
      parentLink.replaceWith(span);
      syncFromDOM();
      return;
    }

    if (range.collapsed) return;
    const url = prompt('URL:');
    if (!url) return;
    document.execCommand('createLink', false, url);
    // Add class to created link
    const links = ref.current.querySelectorAll('a');
    links.forEach((a) => {
      if (!a.classList.contains('quilt-inline-link')) {
        a.classList.add('quilt-inline-link');
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener');
      }
    });
    syncFromDOM();
  }, [syncFromDOM]);

  /**
   * Handles paste events, converting clipboard text to plain text.
   *
   * For multi-line paste: if onPasteMultiline callback is provided,
   * splits text at cursor position and delegates to parent for creating new blocks.
   * For single-line paste: inserts text at cursor using execCommand.
   *
   * @param e - React clipboard event
   */
  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLElement>) => {
      // The capture handler already inserted this paste for a multi-block selection.
      if (e.defaultPrevented) return;
      e.preventDefault();
      const text = e.clipboardData.getData('text/plain');
      const lines = text.split(/\r\n?|\n/);

      if (lines.length > 1 && onPasteMultiline) {
        const el = ref.current;
        if (el) {
          const sel = window.getSelection();
          let cursorOffset = 0;
          if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            const preRange = document.createRange();
            preRange.setStart(el, 0);
            preRange.setEnd(range.startContainer, range.startOffset);
            cursorOffset = preRange.toString().length;
          }
          const fullText = contentToText(contentRef.current);
          const before = fullText.slice(0, cursorOffset);
          const after = fullText.slice(cursorOffset + (sel?.toString().length ?? 0));
          onPasteMultiline(before, lines, after);
          return;
        }
      }

      document.execCommand('insertText', false, text);
    },
    [onPasteMultiline],
  );

  /**
   * Handles drop events to clean up nested styles from drag-and-drop.
   *
   * Browsers often create deeply nested elements when dragging styled text.
   * This handler waits for the drop to complete, then normalizes the DOM
   * to remove duplicate wrapper elements and background colors.
   */
  const handleDrop = useCallback(() => {
    setTimeout(() => {
      if (!ref.current) return;
      normalizeNestedStyles(ref.current);
      syncFromDOM();
    }, 0);
  }, [syncFromDOM]);

  const isEmpty = content.length === 0 || contentToText(content) === '';
  const Tag = tag;

  return (
    <Tag
      ref={ref as any}
      className={`quilt-editable ${className || ''} ${isEmpty ? 'is-empty' : ''}`}
      contentEditable
      suppressContentEditableWarning
      onInput={handleInput}
      onKeyDown={handleKeyDown}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onPaste={handlePaste}
      onDrop={handleDrop}
      data-placeholder={placeholder}
      spellCheck={false}
    />
  );
}

/**
 * Renders InlineContent array to DOM nodes inside the contentEditable element.
 *
 * Converts our structured content model into browser DOM:
 * - Text items → <span> with inline styles (bold, italic, colors, etc.)
 * - Code items → <code> elements
 * - Links → <a> elements with security attributes (target="_blank", rel="noopener")
 * - Mentions → Non-editable <span> with data-mention-* attributes
 * - LaTeX → Non-editable <span> rendered via KaTeX library
 *
 * The mention chip's text comes from `mentionText`, the same function the model
 * measures offsets with. Callers convert DOM positions to model offsets via
 * `Range.toString().length`, so anything painted here that the model measures
 * differently shifts every offset in the block.
 *
 * @param el - The contentEditable HTMLElement to render into
 * @param content - Array of InlineContent items to render
 */
function renderContentToDOM(el: HTMLElement, content: InlineContent[]) {
  const sel = window.getSelection();
  const hadFocus = document.activeElement === el;
  const before = el.textContent ?? '';
  const offset = (node: Node | null, at: number) => {
    if (!node || !el.contains(node)) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.setEnd(node, at);
    return range.toString().length;
  };
  const anchor = sel ? offset(sel.anchorNode, sel.anchorOffset) : null;
  const focus = sel ? offset(sel.focusNode, sel.focusOffset) : null;

  el.innerHTML = '';

  for (const item of content) {
    if (item.type === 'mention') {
      const node = document.createElement('span');
      node.className = `quilt-mention quilt-mention-${item.mentionType}`;
      node.setAttribute('data-mention-type', item.mentionType);
      node.setAttribute('data-mention-id', item.id);
      node.setAttribute('data-mention-name', item.name);
      node.contentEditable = 'false';
      node.textContent = mentionText(item);
      el.appendChild(node);
      continue;
    }

    // Inline LaTeX: non-editable span with KaTeX rendering
    if (item.styles.latex) {
      const node = document.createElement('span');
      node.className = 'quilt-inline-latex';
      node.contentEditable = 'false';
      node.setAttribute('data-latex', item.text);
      try {
        katex.render(item.text, node, { throwOnError: false });
      } catch {
        node.textContent = item.text;
      }
      el.appendChild(node);
      continue;
    }

    let node: HTMLElement;

    if (item.styles.code) {
      node = document.createElement('code');
      node.className = 'quilt-inline-code';
    } else if (item.styles.link) {
      node = document.createElement('a');
      (node as HTMLAnchorElement).href = item.styles.link;
      node.className = 'quilt-inline-link';
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener');
    } else {
      node = document.createElement('span');
    }

    if (item.styles.bold) node.style.fontWeight = 'bold';
    if (item.styles.italic) node.style.fontStyle = 'italic';

    const textDec: string[] = [];
    if (item.styles.underline) textDec.push('underline');
    if (item.styles.strikethrough) textDec.push('line-through');
    if (textDec.length > 0) {
      node.style.textDecoration = textDec.join(' ');
      // Match underline/strikethrough color to text color
      if (item.styles.textColor) {
        node.style.textDecorationColor = item.styles.textColor;
      }
    }

    if (item.styles.textColor) node.style.color = item.styles.textColor;
    if (item.styles.backgroundColor) node.style.backgroundColor = item.styles.backgroundColor;

    node.textContent = item.text;
    el.appendChild(node);
  }

  // Keep both endpoints and selection direction through an external text edit.
  if (hadFocus && sel && anchor !== null && focus !== null) {
    const after = el.textContent ?? '';
    let prefix = 0,
      suffix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix])
      prefix++;
    while (
      suffix < before.length - prefix &&
      suffix < after.length - prefix &&
      before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
    )
      suffix++;
    const rebase = (at: number) =>
      at < prefix
        ? at
        : at >= before.length - suffix
          ? Math.max(0, at + after.length - before.length)
          : after.length - suffix;
    const point = (at: number): [Node, number] => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const length = node.textContent?.length ?? 0;
        if (at <= length) return [node, at];
        at -= length;
      }
      return [el, el.childNodes.length];
    };
    const [anchorNode, anchorAt] = point(rebase(anchor)),
      [focusNode, focusAt] = point(rebase(focus));
    sel.setBaseAndExtent(anchorNode, anchorAt, focusNode, focusAt);
  }
}

/**
 * Parses DOM nodes back into InlineContent array.
 *
 * Handles various DOM structures that can result from:
 * - User typing and browser's native editing
 * - execCommand formatting (bold, italic, createLink, etc.)
 * - Paste operations (may include nested tags)
 * - Drag and drop (can create deeply nested structures)
 *
 * Extracts styles from both element tags (<strong>, <em>) and inline styles.
 * Also checks nested children for styles applied by execCommand.
 *
 * @param el - The contentEditable HTMLElement to parse
 * @returns Array of InlineContent items with merged adjacent identical styles
 */
function parseContentFromDOM(el: HTMLElement): InlineContent[] {
  const result: InlineContent[] = [];

  const appendText = (text: string, styles: TextStyle) => {
    if (!text) return;
    result.push({ type: 'text', text, styles });
  };

  const getNodeStyles = (node: HTMLElement, inherited: TextStyle): TextStyle => {
    const styles: TextStyle = { ...inherited };
    const tag = node.tagName.toLowerCase();
    const fontWeight = parseInt(node.style.fontWeight, 10);

    if (tag === 'code') styles.code = true;
    if (
      tag === 'strong' ||
      tag === 'b' ||
      node.style.fontWeight === 'bold' ||
      (!Number.isNaN(fontWeight) && fontWeight >= 700)
    ) {
      styles.bold = true;
    }
    if (tag === 'em' || tag === 'i' || node.style.fontStyle === 'italic') {
      styles.italic = true;
    }
    if (tag === 'u' || node.style.textDecoration?.includes('underline')) {
      styles.underline = true;
    }
    if (
      tag === 's' ||
      tag === 'del' ||
      tag === 'strike' ||
      node.style.textDecoration?.includes('line-through')
    ) {
      styles.strikethrough = true;
    }
    if (tag === 'a') {
      styles.link = (node as HTMLAnchorElement).href;
    }
    if (node.style.color) {
      styles.textColor = node.style.color;
    }
    if (node.style.backgroundColor) {
      styles.backgroundColor = node.style.backgroundColor;
    }

    return styles;
  };

  const walk = (node: ChildNode, inherited: TextStyle) => {
    if (node.nodeType === Node.TEXT_NODE) {
      appendText(node.textContent || '', { ...inherited });
      return;
    }

    if (!(node instanceof HTMLElement)) return;

    if (node.tagName.toLowerCase() === 'br') {
      appendText('\n', { ...inherited });
      return;
    }

    if (node.classList.contains('quilt-mention')) {
      const mentionType = (node.getAttribute('data-mention-type') || 'user') as 'user' | 'page';
      const id = node.getAttribute('data-mention-id') || '';
      const name =
        node.getAttribute('data-mention-name') || node.textContent?.replace(/^@/, '') || '';
      result.push({ type: 'mention', mentionType, id, name });
      return;
    }

    if (node.classList.contains('quilt-inline-latex')) {
      const latexSrc = node.getAttribute('data-latex') || node.textContent || '';
      if (latexSrc) {
        result.push({ type: 'text', text: latexSrc, styles: { latex: true } });
      }
      return;
    }

    const styles = getNodeStyles(node, inherited);
    if (node.childNodes.length === 0) {
      appendText(node.textContent || '', styles);
      return;
    }

    for (const child of Array.from(node.childNodes)) {
      walk(child, styles);
    }
  };

  for (const node of Array.from(el.childNodes)) {
    walk(node, {});
  }

  return mergeAdjacentContent(result);
}

/**
 * Cleans up nested/duplicate styles after drag-and-drop operations.
 *
 * When dragging styled text, browsers often wrap the content in additional
 * elements, creating structures like:
 *   <span style="background:yellow"><span style="background:yellow">text</span></span>
 *
 * This function:
 * 1. Removes duplicate background colors from parent elements (keeps innermost)
 * 2. Unwraps unnecessary wrapper spans that have no styles
 *
 * @param el - The contentEditable HTMLElement to normalize
 */
function normalizeNestedStyles(el: HTMLElement) {
  const elementsWithBg = Array.from(el.querySelectorAll('[style*="background"]'));

  elementsWithBg.forEach((parent) => {
    const parentEl = parent as HTMLElement;
    const parentBg = parentEl.style.backgroundColor;
    if (!parentBg) return;

    // Check if this element has children with background
    const childrenWithBg = parentEl.querySelectorAll('[style*="background"]');
    if (childrenWithBg.length > 0) {
      // Remove background from parent, keep child's original background
      parentEl.style.backgroundColor = '';
    }
  });

  // Flatten unnecessary wrapper spans
  const spans = Array.from(el.querySelectorAll('span'));
  spans.forEach((span) => {
    // Skip if already removed from DOM
    if (!span.parentNode) return;

    // If span has only one child element and same text content
    if (span.childNodes.length === 1 && span.firstChild instanceof HTMLElement) {
      const child = span.firstChild as HTMLElement;
      if (span.textContent === child.textContent) {
        // If parent span has no meaningful styles, unwrap it
        const hasParentStyles = span.style.cssText.trim().length > 0;
        if (!hasParentStyles) {
          span.replaceWith(child);
        }
      }
    }
  });
}

/**
 * Compares two TextStyle objects for equality.
 *
 * Used by mergeAdjacentContent to determine if adjacent text items
 * can be merged into a single item.
 *
 * @param a - First TextStyle object
 * @param b - Second TextStyle object
 * @returns True if all style properties are equal
 */
function stylesEqual(a: TextStyle, b: TextStyle): boolean {
  return (
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.code === !!b.code &&
    !!a.underline === !!b.underline &&
    !!a.strikethrough === !!b.strikethrough &&
    !!a.latex === !!b.latex &&
    (a.textColor || '') === (b.textColor || '') &&
    (a.backgroundColor || '') === (b.backgroundColor || '') &&
    (a.link || '') === (b.link || '')
  );
}

/**
 * Merges adjacent text items with identical styles.
 *
 * Reduces content array size by combining consecutive text items
 * that have the same formatting. Improves storage efficiency and
 * simplifies content processing.
 *
 * @param content - Array of InlineContent items to merge
 * @returns New array with adjacent identical-style text items combined
 */
function mergeAdjacentContent(content: InlineContent[]): InlineContent[] {
  if (content.length <= 1) return content;
  const result: InlineContent[] = [content[0]];
  for (let i = 1; i < content.length; i++) {
    const prev = result[result.length - 1];
    const curr = content[i];
    if (prev.type === 'text' && curr.type === 'text' && stylesEqual(prev.styles, curr.styles)) {
      prev.text += curr.text;
    } else {
      result.push(curr);
    }
  }
  return result;
}

function contentEqual(a: InlineContent[], b: InlineContent[]): boolean {
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];

    if (left.type !== right.type) return false;

    if (left.type === 'mention' && right.type === 'mention') {
      if (
        left.mentionType !== right.mentionType ||
        left.id !== right.id ||
        left.name !== right.name
      ) {
        return false;
      }
      continue;
    }

    if (left.type === 'text' && right.type === 'text') {
      if (left.text !== right.text || !stylesEqual(left.styles, right.styles)) {
        return false;
      }
    }
  }

  return true;
}
