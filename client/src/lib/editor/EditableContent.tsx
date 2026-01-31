import { useRef, useEffect, useCallback } from 'react';
import type { InlineContent } from './types';
import { contentToText } from './InlineContent';

interface Props {
  content: InlineContent[];
  onChange: (content: InlineContent[]) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLElement>) => void;
  onPasteMultiline?: (beforeCursor: string, lines: string[], afterCursor: string) => void;
  placeholder?: string;
  tag?: 'div' | 'pre';
  className?: string;
}

export function EditableContent({ content, onChange, onKeyDown, onPasteMultiline, placeholder, tag = 'div', className }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const contentRef = useRef(content);
  contentRef.current = content;
  const suppressSyncRef = useRef(false);

  // Render content to DOM when content changes from outside
  useEffect(() => {
    if (!ref.current || suppressSyncRef.current) {
      suppressSyncRef.current = false;
      return;
    }
    const el = ref.current;
    const text = contentToText(content);
    if (el.textContent !== text) {
      renderContentToDOM(el, content);
    }
  }, [content]);

  const syncFromDOM = useCallback(() => {
    if (!ref.current) return;
    const parsed = parseContentFromDOM(ref.current);
    suppressSyncRef.current = true;
    onChange(parsed);
  }, [onChange]);

  const handleInput = useCallback(() => {
    if (isComposingRef.current) return;
    syncFromDOM();
  }, [syncFromDOM]);

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
    syncFromDOM();
  }, [syncFromDOM]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    if (isComposingRef.current) return;

    // Inline formatting shortcuts
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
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
    }

    onKeyDown?.(e);
  }, [onKeyDown, syncFromDOM]);

  const toggleInlineCode = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !ref.current) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) return;

    const selectedText = range.toString();
    // Check if selection is already inside a <code>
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

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLElement>) => {
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    const lines = text.split('\n');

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
        const after = fullText.slice(cursorOffset);
        onPasteMultiline(before, lines, after);
        return;
      }
    }

    document.execCommand('insertText', false, text);
  }, [onPasteMultiline]);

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
      data-placeholder={placeholder}
      spellCheck={false}
    />
  );
}

function renderContentToDOM(el: HTMLElement, content: InlineContent[]) {
  // Save selection
  const sel = window.getSelection();
  const hadFocus = document.activeElement === el;

  el.innerHTML = '';
  if (content.length === 0) return;

  for (const item of content) {
    if (item.type === 'mention') {
      const node = document.createElement('span');
      node.className = `quilt-mention quilt-mention-${item.mentionType}`;
      node.setAttribute('data-mention-type', item.mentionType);
      node.setAttribute('data-mention-id', item.id);
      node.setAttribute('data-mention-name', item.name);
      node.contentEditable = 'false';
      node.textContent = `${item.mentionType === 'page' ? '' : '@'}${item.name}`;
      el.appendChild(node);
      continue;
    }

    let node: HTMLElement;

    if (item.styles.code) {
      node = document.createElement('code');
      node.className = 'quilt-inline-code';
    } else {
      node = document.createElement('span');
    }

    if (item.styles.bold) node.style.fontWeight = 'bold';
    if (item.styles.italic) node.style.fontStyle = 'italic';

    node.textContent = item.text;
    el.appendChild(node);
  }

  // Restore cursor to end if was focused
  if (hadFocus && sel) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
}

function parseContentFromDOM(el: HTMLElement): InlineContent[] {
  const result: InlineContent[] = [];

  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent || '';
      if (text) {
        result.push({ type: 'text', text, styles: {} });
      }
    } else if (node instanceof HTMLElement) {
      // Check for mention element
      if (node.classList.contains('quilt-mention')) {
        const mentionType = (node.getAttribute('data-mention-type') || 'user') as 'user' | 'page';
        const id = node.getAttribute('data-mention-id') || '';
        const name = node.getAttribute('data-mention-name') || node.textContent?.replace(/^@/, '') || '';
        result.push({ type: 'mention', mentionType, id, name });
        continue;
      }

      const text = node.textContent || '';
      if (!text) continue;
      const styles: InlineContent['styles'] = {};
      const tag = node.tagName.toLowerCase();

      if (tag === 'code') styles.code = true;
      if (tag === 'strong' || tag === 'b' || node.style.fontWeight === 'bold' || parseInt(node.style.fontWeight) >= 700) {
        styles.bold = true;
      }
      if (tag === 'em' || tag === 'i' || node.style.fontStyle === 'italic') {
        styles.italic = true;
      }

      // Check nested elements (e.g. <span><strong>text</strong></span>)
      if (node.children.length > 0) {
        for (const child of Array.from(node.querySelectorAll('*'))) {
          const ct = child.tagName.toLowerCase();
          if (ct === 'strong' || ct === 'b') styles.bold = true;
          if (ct === 'em' || ct === 'i') styles.italic = true;
          if (ct === 'code') styles.code = true;
        }
      }

      result.push({ type: 'text', text, styles });
    }
  }

  return mergeAdjacentContent(result);
}

function mergeAdjacentContent(content: InlineContent[]): InlineContent[] {
  if (content.length <= 1) return content;
  const result: InlineContent[] = [content[0]];
  for (let i = 1; i < content.length; i++) {
    const prev = result[result.length - 1];
    const curr = content[i];
    if (
      prev.type === 'text' && curr.type === 'text' &&
      prev.styles.bold === curr.styles.bold &&
      prev.styles.italic === curr.styles.italic &&
      prev.styles.code === curr.styles.code
    ) {
      prev.text += curr.text;
    } else {
      result.push(curr);
    }
  }
  return result;
}
