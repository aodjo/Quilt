/**
 * AiToolbarPanel - Notion-style AI action panel for selected text.
 *
 * Shows an input field and categorized AI actions when triggered
 * from the format toolbar's AI button.
 */
import { useState, useRef, useEffect, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { Pencil, FileText, CheckSquare } from 'lucide-react';
import { useI18n } from '../../i18n';

const ICON = { size: 18, strokeWidth: 1.5 } as const;

interface TextContent {
  type: 'text';
  text: string;
  styles: Record<string, boolean>;
}

/**
 * Parses AI JSON response to content array.
 * Falls back to plain text if parsing fails.
 */
function parseAiResponse(text: string): TextContent[] {
  try {
    // Try to extract JSON from markdown code block or raw JSON
    let jsonStr = text.trim();
    const codeBlockMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (codeBlockMatch) {
      jsonStr = codeBlockMatch[1].trim();
    }

    const parsed = JSON.parse(jsonStr);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].type === 'text') {
      return parsed;
    }
  } catch {
    // JSON parsing failed
  }

  // Fallback: return as plain text
  return [{ type: 'text', text, styles: {} }];
}

/**
 * Renders AI response content with styles for preview.
 */
function renderStyledContent(text: string): React.ReactNode {
  const content = parseAiResponse(text);
  return content.map((c, i) => {
    let el: React.ReactNode = c.text;
    if (c.styles.bold) el = <strong key={`b${i}`}>{el}</strong>;
    if (c.styles.italic) el = <em key={`i${i}`}>{el}</em>;
    if (c.styles.underline) el = <u key={`u${i}`}>{el}</u>;
    if (c.styles.strikethrough) el = <s key={`s${i}`}>{el}</s>;
    if (c.styles.code) el = <code key={`c${i}`}>{el}</code>;
    return <span key={i}>{el}</span>;
  });
}

/**
 * Prompt files that exist in server/prompts/toolbar/ (basename without .md).
 * The server resolves promptType 'toolbar-<basename>' to that file and rejects
 * anything else, so every action must map onto one of these.
 */
type ToolbarPrompt =
  | 'custom'
  | 'explain'
  | 'fix'
  | 'improve'
  | 'longer'
  | 'shorter'
  | 'summarize'
  | 'translate';

interface AiAction {
  id: string;
  label: string;
  icon: React.ReactNode;
  /** Prompt file this action runs with. */
  prompt: ToolbarPrompt;
  needsInput?: boolean;
  promptPrefix?: string;
}

interface AiCategory {
  label: string;
  actions: AiAction[];
}

function getAiCategories(
  t: (key: string, params?: Record<string, string | number>) => string,
): AiCategory[] {
  return [
    {
      label: t('aiToolbar.category.edit'),
      actions: [
        {
          id: 'improve',
          label: t('aiToolbar.action.improve'),
          icon: <Pencil {...ICON} />,
          prompt: 'improve',
        },
        { id: 'fix', label: t('aiToolbar.action.fix'), icon: <Pencil {...ICON} />, prompt: 'fix' },
        {
          id: 'shorter',
          label: t('aiToolbar.action.shorter'),
          icon: <Pencil {...ICON} />,
          prompt: 'shorter',
        },
        {
          id: 'longer',
          label: t('aiToolbar.action.longer'),
          icon: <Pencil {...ICON} />,
          prompt: 'longer',
        },
      ],
    },
    {
      label: t('aiToolbar.category.transform'),
      actions: [
        {
          id: 'summarize',
          label: t('aiToolbar.action.summarize'),
          icon: <FileText {...ICON} />,
          prompt: 'summarize',
        },
        {
          id: 'explain',
          label: t('aiToolbar.action.explain'),
          icon: <FileText {...ICON} />,
          prompt: 'explain',
        },
        // No dedicated prompt file exists, so the generic custom prompt runs with
        // the instruction carried in the message content.
        {
          id: 'action-items',
          label: t('aiToolbar.action.actionItems'),
          icon: <CheckSquare {...ICON} />,
          prompt: 'custom',
          promptPrefix: t('aiToolbar.action.actionItems'),
        },
      ],
    },
    {
      label: t('aiToolbar.category.translate'),
      actions: [
        // The target language travels in the message content; the prompt file is shared.
        {
          id: 'translate-en',
          label: t('aiToolbar.action.translateEn'),
          icon: <Pencil {...ICON} />,
          prompt: 'translate',
          promptPrefix: t('aiToolbar.prompt.translateEn'),
        },
        {
          id: 'translate-ko',
          label: t('aiToolbar.action.translateKo'),
          icon: <Pencil {...ICON} />,
          prompt: 'translate',
          promptPrefix: t('aiToolbar.prompt.translateKo'),
        },
        {
          id: 'translate-ja',
          label: t('aiToolbar.action.translateJa'),
          icon: <Pencil {...ICON} />,
          prompt: 'translate',
          promptPrefix: t('aiToolbar.prompt.translateJa'),
        },
      ],
    },
  ];
}

interface Props {
  x: number;
  y: number;
  selectedText: string;
  blockIds: string[];
  onClose: () => void;
}

export function AiToolbarPanel({ x, y, selectedText: _selectedText, blockIds, onClose }: Props) {
  const { t } = useI18n();
  const { outline, dispatch, saveSnapshot } = useEditorContext();
  const [prompt, setPrompt] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hoveredAction, setHoveredAction] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const aiCategories = getAiCategories(t);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Close on outside click - but not during loading or when showing result/error
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (loading || result || error) return; // Don't close during AI operation
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onClose, loading, result, error]);

  // Close on escape - but not during loading
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose, loading]);

  const executeAi = useCallback(
    async (actionId: string, customPrompt?: string) => {
      if (loading) return;
      setLoading(true);
      setResult(null);
      setError(null);

      try {
        const modelsRes = await fetch('/api/ai/models');
        const modelsData = await modelsRes.json();
        const providers = modelsData.providers || [];
        if (providers.length === 0) {
          setError(t('aiToolbar.noApiKey'));
          setLoading(false);
          return;
        }

        const provider = providers[0].provider;
        const model = providers[0].models[0]?.id;

        const action = aiCategories.flatMap((c) => c.actions).find((a) => a.id === actionId);

        // Get block content with styles
        const blockContents: TextContent[][] = [];
        for (const id of blockIds) {
          const block = outline.blocks.find((b) => b.id === id);
          if (block?.content) {
            blockContents.push(block.content as TextContent[]);
          }
        }
        const contentJson = JSON.stringify(blockContents.flat());

        let messageContent: string;
        if (customPrompt) {
          messageContent = `${customPrompt}\n\n${t('aiToolbar.targetContent')}:\n${contentJson}`;
        } else if (action?.promptPrefix) {
          messageContent = `${action.promptPrefix}\n\n${contentJson}`;
        } else {
          messageContent = contentJson;
        }

        // Must stay in the 'toolbar-<basename>' shape the server allowlists.
        const promptType = customPrompt
          ? 'toolbar-custom'
          : `toolbar-${action?.prompt || 'custom'}`;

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
          setError(t('aiToolbar.requestFailed'));
          setLoading(false);
          return;
        }

        const reader = res.body?.getReader();
        if (!reader) {
          setError(t('aiToolbar.requestFailed'));
          setLoading(false);
          return;
        }

        const decoder = new TextDecoder();
        let text = '';
        let buffer = '';
        let streamError: string | null = null;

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
              } else if (data.type === 'error') {
                streamError = typeof data.message === 'string' ? data.message : '';
              }
            } catch {
              /* skip */
            }
          }
        }

        // A stream that failed mid-flight leaves partial or empty output; show the
        // failure instead of silently ending with nothing.
        if (streamError !== null) {
          setResult(null);
          setError(
            streamError
              ? `${t('aiToolbar.requestFailed')}: ${streamError}`
              : t('aiToolbar.requestFailed'),
          );
          setLoading(false);
          return;
        }

        if (!text) {
          setError(t('aiToolbar.requestFailed'));
          setLoading(false);
          return;
        }

        setResult(text);
      } catch {
        setError(t('aiToolbar.networkError'));
      }
      setLoading(false);
    },
    [loading, outline.blocks, blockIds, aiCategories, t],
  );

  const handleSubmit = useCallback(() => {
    if (!prompt.trim()) return;
    executeAi('custom', prompt);
  }, [prompt, executeAi]);

  const handleAccept = useCallback(() => {
    if (!result || blockIds.length === 0) return;

    saveSnapshot();

    const content = parseAiResponse(result);
    dispatch({
      type: 'UPDATE_BLOCK_CONTENT',
      id: blockIds[0],
      content,
    });
    for (let i = 1; i < blockIds.length; i++) {
      dispatch({ type: 'DELETE_BLOCK', id: blockIds[i] });
    }
    onClose();
  }, [result, blockIds, dispatch, onClose, saveSnapshot]);

  // Adjust position to stay in viewport
  const adjustedY = Math.min(y, window.innerHeight - 400);
  const adjustedX = Math.min(Math.max(x - 200, 10), window.innerWidth - 420);

  return (
    <div
      ref={containerRef}
      className="quilt-ai-panel"
      style={{ top: adjustedY, left: adjustedX }}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Input area */}
      <div className="quilt-ai-panel-input-area">
        <input
          ref={inputRef}
          type="text"
          className="quilt-ai-panel-input"
          placeholder={t('aiToolbar.inputPlaceholder')}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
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
          {t('aiToolbar.processing')}
        </div>
      )}

      {/* Error */}
      {error && !loading && (
        <div className="quilt-ai-panel-result quilt-ai-panel-error">
          <div className="quilt-ai-panel-result-text">{error}</div>
          <div className="quilt-ai-panel-result-actions">
            <button className="quilt-ai-reject" onClick={() => setError(null)}>
              {t('aiToolbar.retry')}
            </button>
            <button className="quilt-ai-reject" onClick={onClose}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}

      {/* Result */}
      {result && !loading && (
        <div className="quilt-ai-panel-result">
          <div className="quilt-ai-panel-result-text">{renderStyledContent(result)}</div>
          <div className="quilt-ai-panel-result-actions">
            <button className="quilt-ai-accept" onClick={handleAccept}>
              {t('aiToolbar.replace')}
            </button>
            <button className="quilt-ai-reject" onClick={() => setResult(null)}>
              {t('aiToolbar.retry')}
            </button>
            <button className="quilt-ai-reject" onClick={onClose}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}

      {/* Action menu - only show when not loading and no result or error */}
      {!loading && !result && !error && (
        <div className="quilt-ai-panel-menu">
          {aiCategories.map((category) => (
            <div key={category.label} className="quilt-ai-panel-category">
              <div className="quilt-ai-panel-category-label">{category.label}</div>
              {category.actions.map((action) => (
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
