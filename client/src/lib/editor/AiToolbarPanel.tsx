/**
 * AiToolbarPanel - Notion-style AI action panel for selected text.
 *
 * Shows an input field and categorized AI actions when triggered
 * from the format toolbar's AI button.
 */
import { useState, useRef, useEffect, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { Pencil, FileText, CheckSquare } from 'lucide-react';

const ICON = { size: 18, strokeWidth: 1.5 } as const;

interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  code?: boolean;
}

interface TextContent {
  type: 'text';
  text: string;
  styles: InlineStyle;
}

/**
 * Parses markdown-style formatting to content array with styles.
 */
function parseMarkdownToContent(text: string): TextContent[] {
  const result: TextContent[] = [];

  // Pattern to match markdown formatting
  // Order matters: longer patterns first
  const patterns = [
    { regex: /\*\*\*(.+?)\*\*\*/g, styles: { bold: true, italic: true } },
    { regex: /\*\*(.+?)\*\*/g, styles: { bold: true } },
    { regex: /\*(.+?)\*/g, styles: { italic: true } },
    { regex: /__(.+?)__/g, styles: { bold: true } },
    { regex: /_(.+?)_/g, styles: { italic: true } },
    { regex: /~~(.+?)~~/g, styles: { strikethrough: true } },
    { regex: /`(.+?)`/g, styles: { code: true } },
  ];

  // Simple approach: process text and extract styled segments
  const segments: { start: number; end: number; text: string; styles: InlineStyle }[] = [];

  for (const { regex, styles } of patterns) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      segments.push({
        start: match.index,
        end: match.index + match[0].length,
        text: match[1],
        styles,
      });
    }
  }

  // Sort by start position
  segments.sort((a, b) => a.start - b.start);

  // Remove overlapping segments (keep first)
  const filtered: typeof segments = [];
  for (const seg of segments) {
    const overlaps = filtered.some(f =>
      (seg.start >= f.start && seg.start < f.end) ||
      (seg.end > f.start && seg.end <= f.end)
    );
    if (!overlaps) filtered.push(seg);
  }

  // Build result
  let pos = 0;
  for (const seg of filtered) {
    if (seg.start > pos) {
      result.push({ type: 'text', text: text.slice(pos, seg.start), styles: {} });
    }
    result.push({ type: 'text', text: seg.text, styles: seg.styles });
    pos = seg.end;
  }
  if (pos < text.length) {
    result.push({ type: 'text', text: text.slice(pos), styles: {} });
  }

  return result.length > 0 ? result : [{ type: 'text', text, styles: {} }];
}

interface AiAction {
  id: string;
  label: string;
  icon: React.ReactNode;
  needsInput?: boolean;
  promptPrefix?: string;
}

interface AiCategory {
  label: string;
  actions: AiAction[];
}

const AI_CATEGORIES: AiCategory[] = [
  {
    label: '편집',
    actions: [
      { id: 'improve', label: '글쓰기 개선', icon: <Pencil {...ICON} /> },
      { id: 'fix', label: '맞춤법 교정', icon: <Pencil {...ICON} /> },
      { id: 'shorter', label: '더 짧게', icon: <Pencil {...ICON} /> },
      { id: 'longer', label: '더 길게', icon: <Pencil {...ICON} /> },
    ],
  },
  {
    label: '변환',
    actions: [
      { id: 'summarize', label: '요약', icon: <FileText {...ICON} /> },
      { id: 'explain', label: '설명', icon: <FileText {...ICON} /> },
      { id: 'action-items', label: '액션 아이템 추출', icon: <CheckSquare {...ICON} /> },
    ],
  },
  {
    label: '번역',
    actions: [
      { id: 'translate-en', label: '영어로 번역', icon: <Pencil {...ICON} />, promptPrefix: '영어로 번역:' },
      { id: 'translate-ko', label: '한국어로 번역', icon: <Pencil {...ICON} />, promptPrefix: '한국어로 번역:' },
      { id: 'translate-ja', label: '일본어로 번역', icon: <Pencil {...ICON} />, promptPrefix: '일본어로 번역:' },
    ],
  },
];

interface Props {
  x: number;
  y: number;
  selectedText: string;
  blockIds: string[];
  onClose: () => void;
}

export function AiToolbarPanel({ x, y, selectedText, blockIds, onClose }: Props) {
  const { dispatch } = useEditorContext();
  const [prompt, setPrompt] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [hoveredAction, setHoveredAction] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Close on outside click - but not during loading or when showing result
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (loading || result) return; // Don't close during AI operation
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onClose, loading, result]);

  // Close on escape - but not during loading
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose, loading]);

  const executeAi = useCallback(async (actionId: string, customPrompt?: string) => {
    if (loading) return;
    setLoading(true);
    setResult(null);

    try {
      const modelsRes = await fetch('/api/ai/models');
      const modelsData = await modelsRes.json();
      const providers = modelsData.providers || [];
      if (providers.length === 0) {
        setResult('API 키가 설정되지 않았습니다.');
        setLoading(false);
        return;
      }

      const provider = providers[0].provider;
      const model = providers[0].models[0]?.id;

      const action = AI_CATEGORIES.flatMap(c => c.actions).find(a => a.id === actionId);
      let messageContent = selectedText;
      if (customPrompt) {
        messageContent = `${customPrompt}\n\n대상 텍스트:\n${selectedText}`;
      } else if (action?.promptPrefix) {
        messageContent = `${action.promptPrefix}\n\n${selectedText}`;
      }

      const promptType = customPrompt ? 'toolbar-custom' : `toolbar-${actionId.replace('-', '/')}`;

      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model,
          messages: [{ role: 'user', content: messageContent }],
          promptType,
        }),
      });

      if (!res.ok) {
        setResult('AI 요청 실패');
        setLoading(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        setLoading(false);
        return;
      }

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
            if (data.type === 'token') {
              text += data.text;
              setResult(text);
            }
          } catch { /* skip */ }
        }
      }

      setResult(text);
    } catch {
      setResult('네트워크 오류');
    }
    setLoading(false);
  }, [loading, selectedText]);

  const handleSubmit = useCallback(() => {
    if (!prompt.trim()) return;
    executeAi('custom', prompt);
  }, [prompt, executeAi]);

  const handleAccept = useCallback(() => {
    if (!result || blockIds.length === 0) return;
    const content = parseMarkdownToContent(result);
    dispatch({
      type: 'UPDATE_BLOCK_CONTENT',
      id: blockIds[0],
      content,
    });
    for (let i = 1; i < blockIds.length; i++) {
      dispatch({ type: 'DELETE_BLOCK', id: blockIds[i] });
    }
    onClose();
  }, [result, blockIds, dispatch, onClose]);

  // Adjust position to stay in viewport
  const adjustedY = Math.min(y, window.innerHeight - 400);
  const adjustedX = Math.min(Math.max(x - 200, 10), window.innerWidth - 420);

  return (
    <div
      ref={containerRef}
      className="quilt-ai-panel"
      style={{ top: adjustedY, left: adjustedX }}
      onMouseDown={e => e.stopPropagation()}
      onMouseUp={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      {/* Input area */}
      <div className="quilt-ai-panel-input-area">
        <input
          ref={inputRef}
          type="text"
          className="quilt-ai-panel-input"
          placeholder="AI에게 무엇이든 요청하세요..."
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && prompt.trim()) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          disabled={loading}
        />
        <button
          className="quilt-ai-panel-submit"
          onClick={handleSubmit}
          disabled={!prompt.trim() || loading}
        >
          <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
            <path d="M10 17.625a7.625 7.625 0 1 0 0-15.25 7.625 7.625 0 0 0 0 15.25m3.042-8.07a.625.625 0 0 1-.884 0L10.625 8.02v5.466a.625.625 0 1 1-1.25 0V8.021L7.842 9.554a.625.625 0 1 1-.884-.883l2.6-2.6a.625.625 0 0 1 .884 0l2.6 2.6a.625.625 0 0 1 0 .883" />
          </svg>
        </button>
      </div>

      {/* Loading state */}
      {loading && (
        <div className="quilt-ai-panel-loading">
          <span className="ai-tool-spinner" />
          AI 처리 중...
        </div>
      )}

      {/* Result */}
      {result && !loading && (
        <div className="quilt-ai-panel-result">
          <div className="quilt-ai-panel-result-text">{result}</div>
          <div className="quilt-ai-panel-result-actions">
            <button className="quilt-ai-accept" onClick={handleAccept}>교체</button>
            <button className="quilt-ai-reject" onClick={() => setResult(null)}>다시</button>
            <button className="quilt-ai-reject" onClick={onClose}>취소</button>
          </div>
        </div>
      )}

      {/* Action menu - only show when not loading and no result */}
      {!loading && !result && (
        <div className="quilt-ai-panel-menu">
          {AI_CATEGORIES.map(category => (
            <div key={category.label} className="quilt-ai-panel-category">
              <div className="quilt-ai-panel-category-label">{category.label}</div>
              {category.actions.map(action => (
                <button
                  key={action.id}
                  className={`quilt-ai-panel-action${hoveredAction === action.id ? ' hovered' : ''}`}
                  onMouseEnter={() => setHoveredAction(action.id)}
                  onMouseLeave={() => setHoveredAction(null)}
                  onClick={() => executeAi(action.id)}
                >
                  <span className="quilt-ai-panel-action-icon">{action.icon}</span>
                  <span className="quilt-ai-panel-action-label">{action.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
