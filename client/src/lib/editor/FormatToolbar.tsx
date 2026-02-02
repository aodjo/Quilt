import { useState, useRef, useEffect, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { TEXT_COLORS, BG_COLORS, COLOR_MAP, BG_COLOR_MAP } from './colors';
import { BLOCK_TYPES } from './ContextMenu';
import {
  Bold, Italic, Underline, Strikethrough, Code2, Link2,
  Type, Sparkles, Highlighter, Baseline,
} from 'lucide-react';

const ICON = { size: 16, strokeWidth: 2 } as const;

const AI_ACTIONS = [
  { id: 'improve', label: '글쓰기 개선' },
  { id: 'fix', label: '맞춤법 교정' },
  { id: 'shorter', label: '더 짧게' },
  { id: 'longer', label: '더 길게' },
  { id: 'summarize', label: '요약' },
  { id: 'explain', label: '설명' },
  { id: 'translate', label: '영어로 번역', lang: '영어' },
  { id: 'translate', label: '한국어로 번역', lang: '한국어' },
  { id: 'translate', label: '일본어로 번역', lang: '일본어' },
] as const;

/* ── Cross-block helpers ── */

function getBlockElement(node: Node): Element | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  return el?.closest('[data-block-id]') || null;
}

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

function setRangeAtCharOffset(container: HTMLElement, range: Range, start: number, end: number): boolean {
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

/** Get ordered block IDs covered by the current selection */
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
  return allBlocks.slice(from, to + 1)
    .map(el => el.getAttribute('data-block-id') || '')
    .filter(Boolean);
}

function isCrossBlock(): boolean {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  const a = getBlockElement(range.startContainer);
  const b = getBlockElement(range.endContainer);
  return !!(a && b && a !== b);
}

/* ── Component ── */

export function FormatToolbar() {
  const { formatToolbar, closeFormatToolbar, dispatch } = useEditorContext();
  const [dropdown, setDropdown] = useState<'type' | 'textColor' | 'bgColor' | 'ai' | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiResult, setAiResult] = useState<string | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const savedSelRef = useRef<{ text: string; blockIds: string[] } | null>(null);
  const readyRef = useRef(false);

  // Reset state when toolbar opens/closes
  useEffect(() => {
    if (formatToolbar) {
      setDropdown(null);
      setAiLoading(false);
      setAiResult(null);
      const sel = window.getSelection();
      const text = sel?.toString().trim() || '';
      const blockIds = getSelectedBlockIds();
      savedSelRef.current = { text, blockIds };
      readyRef.current = false;
      const timer = setTimeout(() => { readyRef.current = true; }, 200);
      return () => clearTimeout(timer);
    } else {
      readyRef.current = false;
    }
  }, [formatToolbar]);

  // Close on outside mousedown
  useEffect(() => {
    if (!formatToolbar) return;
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
  }, [formatToolbar, closeFormatToolbar]);

  /** Apply execCommand across blocks — handles both single and cross-block */
  const execFormat = useCallback((cmd: string, val?: string) => {
    if (!isCrossBlock()) {
      document.execCommand(cmd, false, val);
      return;
    }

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
    const startCharOff = startEditable ? getCharOffset(startEditable, range.startContainer, range.startOffset) : 0;
    const endCharOff = endEditable ? getCharOffset(endEditable, range.endContainer, range.endOffset) : 0;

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
  }, []);

  const getBlockId = useCallback((): string | null => {
    const ids = savedSelRef.current?.blockIds;
    if (ids && ids.length > 0) return ids[0];
    const sel = window.getSelection();
    const node = sel?.anchorNode;
    if (!node) return null;
    const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
    return el?.closest('[data-block-id]')?.getAttribute('data-block-id') || null;
  }, []);

  const handleTurnInto = useCallback((type: (typeof BLOCK_TYPES)[number]['type'], props?: Record<string, any>) => {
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
  }, [dispatch, getBlockId]);

  const handleTextColor = useCallback((color: string) => {
    const hex = COLOR_MAP[color] || color;
    if (color === 'default') {
      execFormat('removeFormat');
    } else {
      execFormat('foreColor', hex);
    }
    setDropdown(null);
  }, [execFormat]);

  const handleBgColor = useCallback((color: string) => {
    const hex = BG_COLOR_MAP[color] || color;
    if (color === 'default') {
      execFormat('hiliteColor', 'transparent');
    } else {
      execFormat('hiliteColor', hex);
    }
    setDropdown(null);
  }, [execFormat]);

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
      editable?.querySelectorAll('a:not(.quilt-inline-link)').forEach(a => {
        a.classList.add('quilt-inline-link');
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener');
      });
    }
  }, []);

  const handleAiAction = useCallback(async (action: typeof AI_ACTIONS[number]) => {
    const selectedText = savedSelRef.current?.text;
    if (!selectedText || aiLoading) return;

    setAiLoading(true);
    setAiResult(null);

    try {
      const modelsRes = await fetch('/api/ai/models');
      const modelsData = await modelsRes.json();
      const providers = modelsData.providers || [];
      if (providers.length === 0) {
        setAiResult('API 키가 설정되지 않았습니다.');
        setAiLoading(false);
        return;
      }
      const provider = providers[0].provider;
      const model = providers[0].models[0]?.id;

      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model,
          messages: [{
            role: 'user',
            content: 'lang' in action && action.lang
              ? `${action.lang}로 번역:\n\n${selectedText}`
              : selectedText,
          }],
          promptType: `toolbar-${action.id}`,
        }),
      });

      if (!res.ok) {
        setAiResult('AI 요청 실패');
        setAiLoading(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) { setAiLoading(false); return; }

      const decoder = new TextDecoder();
      let text = '';
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const data = JSON.parse(line.slice(6));
            if (data.type === 'token') text += data.text;
          } catch { /* skip */ }
        }
      }

      setAiResult(text);
    } catch {
      setAiResult('네트워크 오류');
    }
    setAiLoading(false);
  }, [aiLoading]);

  const handleAiAccept = useCallback(() => {
    const saved = savedSelRef.current;
    if (!saved || !aiResult || saved.blockIds.length === 0) return;

    // Put AI result in the first block
    dispatch({
      type: 'UPDATE_BLOCK_CONTENT',
      id: saved.blockIds[0],
      content: [{ type: 'text', text: aiResult, styles: {} }],
    });
    // Delete remaining blocks that were part of the selection
    for (let i = 1; i < saved.blockIds.length; i++) {
      dispatch({ type: 'DELETE_BLOCK', id: saved.blockIds[i] });
    }
    closeFormatToolbar();
  }, [aiResult, dispatch, closeFormatToolbar]);

  if (!formatToolbar) return null;
  const { x, y } = formatToolbar;

  // If AI result is showing, render result panel instead
  if (aiResult) {
    return (
      <div
        ref={toolbarRef}
        className="quilt-format-toolbar quilt-format-ai-result"
        style={{ top: y, left: x }}
        onMouseDown={e => e.preventDefault()}
        onMouseUp={e => e.stopPropagation()}
      >
        <div className="quilt-ai-result-text">{aiResult}</div>
        <div className="quilt-ai-result-actions">
          <button className="quilt-ai-accept" onMouseDown={e => { e.preventDefault(); handleAiAccept(); }}>교체</button>
          <button className="quilt-ai-reject" onMouseDown={e => { e.preventDefault(); closeFormatToolbar(); }}>취소</button>
        </div>
      </div>
    );
  }

  if (aiLoading) {
    return (
      <div
        ref={toolbarRef}
        className="quilt-format-toolbar quilt-format-ai-loading"
        style={{ top: y, left: x }}
        onMouseDown={e => e.preventDefault()}
        onMouseUp={e => e.stopPropagation()}
      >
        <span className="ai-tool-spinner" />
        AI 처리 중...
      </div>
    );
  }

  return (
    <div
      ref={toolbarRef}
      className="quilt-format-toolbar"
      style={{ top: y, left: x }}
      onMouseDown={e => e.preventDefault()}
      onMouseUp={e => e.stopPropagation()}
    >
      {/* Type dropdown */}
      <button
        className={`quilt-format-btn${dropdown === 'type' ? ' active' : ''}`}
        data-tooltip="블록 타입"
        onMouseDown={e => { e.preventDefault(); setDropdown(dropdown === 'type' ? null : 'type'); }}
      >
        <Type {...ICON} />
      </button>

      <div className="quilt-format-separator" />

      {/* Bold */}
      <button className="quilt-format-btn" data-tooltip="굵게" onMouseDown={e => { e.preventDefault(); execFormat('bold'); }}>
        <Bold {...ICON} />
      </button>
      {/* Italic */}
      <button className="quilt-format-btn" data-tooltip="기울임" onMouseDown={e => { e.preventDefault(); execFormat('italic'); }}>
        <Italic {...ICON} />
      </button>
      {/* Underline */}
      <button className="quilt-format-btn" data-tooltip="밑줄" onMouseDown={e => { e.preventDefault(); execFormat('underline'); }}>
        <Underline {...ICON} />
      </button>
      {/* Strikethrough */}
      <button className="quilt-format-btn" data-tooltip="취소선" onMouseDown={e => { e.preventDefault(); execFormat('strikeThrough'); }}>
        <Strikethrough {...ICON} />
      </button>
      {/* Code */}
      <button className="quilt-format-btn" data-tooltip="코드" onMouseDown={e => { e.preventDefault(); execFormat('insertHTML', '<code class="quilt-inline-code">' + (window.getSelection()?.toString() || '') + '</code>'); }}>
        <Code2 {...ICON} />
      </button>

      <div className="quilt-format-separator" />

      {/* Link */}
      <button className="quilt-format-btn" data-tooltip="링크" onMouseDown={e => { e.preventDefault(); handleLink(); }}>
        <Link2 {...ICON} />
      </button>

      <div className="quilt-format-separator" />

      {/* Text color */}
      <button
        className={`quilt-format-btn${dropdown === 'textColor' ? ' active' : ''}`}
        data-tooltip="텍스트 색"
        onMouseDown={e => { e.preventDefault(); setDropdown(dropdown === 'textColor' ? null : 'textColor'); }}
      >
        <Baseline {...ICON} />
      </button>
      {/* Background color */}
      <button
        className={`quilt-format-btn${dropdown === 'bgColor' ? ' active' : ''}`}
        data-tooltip="배경 색"
        onMouseDown={e => { e.preventDefault(); setDropdown(dropdown === 'bgColor' ? null : 'bgColor'); }}
      >
        <Highlighter {...ICON} />
      </button>

      <div className="quilt-format-separator" />

      {/* AI */}
      <button
        className={`quilt-format-btn${dropdown === 'ai' ? ' active' : ''}`}
        data-tooltip="AI"
        onMouseDown={e => e.preventDefault()}
        onMouseEnter={() => { if (readyRef.current) setDropdown('ai'); }}
      >
        <Sparkles {...ICON} />
      </button>

      {/* ── Dropdowns ── */}

      {/* Type dropdown */}
      {dropdown === 'type' && (
        <div className="quilt-format-dropdown">
          {BLOCK_TYPES.map(item => (
            <div
              key={item.label}
              className="quilt-format-dropdown-item"
              onMouseDown={e => { e.preventDefault(); handleTurnInto(item.type, item.props); }}
            >
              {item.icon}
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      )}

      {/* Text color dropdown */}
      {dropdown === 'textColor' && (
        <div className="quilt-format-dropdown quilt-format-color-dropdown">
          {TEXT_COLORS.map(c => (
            <div
              key={c.value}
              className="quilt-format-dropdown-item"
              onMouseDown={e => { e.preventDefault(); handleTextColor(c.value); }}
            >
              <span className="quilt-color-swatch" style={{ color: COLOR_MAP[c.value] }}>A</span>
              <span>{c.label}</span>
            </div>
          ))}
        </div>
      )}

      {/* Background color dropdown */}
      {dropdown === 'bgColor' && (
        <div className="quilt-format-dropdown quilt-format-color-dropdown">
          {BG_COLORS.map(c => (
            <div
              key={c.value}
              className="quilt-format-dropdown-item"
              onMouseDown={e => { e.preventDefault(); handleBgColor(c.value); }}
            >
              <span
                className="quilt-color-swatch-bg"
                style={{
                  background: BG_COLOR_MAP[c.value],
                  border: c.value === 'default' ? '1px solid var(--border-color, #ddd)' : 'none',
                }}
              />
              <span>{c.label}</span>
            </div>
          ))}
        </div>
      )}

      {/* AI dropdown */}
      {dropdown === 'ai' && (
        <div className="quilt-format-dropdown">
          {AI_ACTIONS.map(action => (
            <div
              key={action.label}
              className="quilt-format-dropdown-item"
              onMouseDown={e => { e.preventDefault(); handleAiAction(action); }}
            >
              <span>{action.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
