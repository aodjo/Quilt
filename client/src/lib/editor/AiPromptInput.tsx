/**
 * AiPromptInput - Inline AI action prompt component.
 *
 * Displays an input field for AI actions that require user input,
 * shows loading state during generation, and allows accepting
 * or rejecting the AI-generated content.
 */
import { useState, useRef, useEffect, useCallback } from 'react';
import { useEditorContext } from './EditorContext';
import { createBlock } from './utils';
import { X } from 'lucide-react';

/**
 * Configuration for an AI action type.
 *
 * @property placeholder - Input placeholder text
 * @property needsInput - Whether action requires user input
 * @property buildUserMessage - Builds the prompt message from user input and context
 */
interface ActionConfig {
  placeholder: string;
  needsInput: boolean;
  buildUserMessage: (userPrompt: string, pageContent: string) => string;
}

/** Configuration map for each AI action type. */
const ACTION_CONFIGS: Record<string, ActionConfig> = {
  continue: {
    placeholder: '',
    needsInput: false,
    buildUserMessage: (_, pageContent) => pageContent,
  },
  write: {
    placeholder: '작성할 내용을 설명하세요...',
    needsInput: true,
    buildUserMessage: (userPrompt, pageContent) =>
      pageContent.trim() ? `${userPrompt}\n\n참고 맥락:\n${pageContent}` : userPrompt,
  },
  summarize: {
    placeholder: '',
    needsInput: false,
    buildUserMessage: (_, pageContent) => pageContent,
  },
  'action-items': {
    placeholder: '',
    needsInput: false,
    buildUserMessage: (_, pageContent) => pageContent,
  },
  brainstorm: {
    placeholder: '브레인스토밍할 주제를 입력하세요...',
    needsInput: true,
    buildUserMessage: (userPrompt, pageContent) =>
      pageContent.trim() ? `${userPrompt}\n\n참고 맥락:\n${pageContent}` : userPrompt,
  },
  table: {
    placeholder: '표로 정리할 내용을 입력하세요...',
    needsInput: true,
    buildUserMessage: (userPrompt, pageContent) =>
      pageContent.trim() ? `${userPrompt}\n\n참고 맥락:\n${pageContent}` : userPrompt,
  },
  flowchart: {
    placeholder: '플로우차트로 정리할 프로세스를 입력하세요...',
    needsInput: true,
    buildUserMessage: (userPrompt, pageContent) =>
      pageContent.trim() ? `${userPrompt}\n\n참고 맥락:\n${pageContent}` : userPrompt,
  },
};

/**
 * Props for AiPromptInput component.
 *
 * @property blockId - ID of the block where AI content will be inserted
 * @property action - AI action type identifier
 * @property onClose - Callback when input is closed
 */
interface Props {
  blockId: string;
  action: string;
  onClose: () => void;
}

/**
 * Renders an inline AI prompt input near a block.
 *
 * Workflow:
 * 1. For actions needing input, shows text field
 * 2. On submit, calls AI API with page context
 * 3. Streams response and displays result
 * 4. User can accept (insert as blocks) or reject
 *
 * @param props - AiPromptInput props
 * @returns Positioned input overlay
 */
export function AiPromptInput({ blockId, action, onClose }: Props) {
  const { dispatch } = useEditorContext();
  const [prompt, setPrompt] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number; width: number } | null>(null);

  // Calculate position near the block
  useEffect(() => {
    const blockEl = document.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement;
    if (blockEl) {
      const rect = blockEl.getBoundingClientRect();
      let top = rect.bottom + 4;
      const left = rect.left;
      const width = rect.width;
      // If it would go off-screen, position above
      const estimatedHeight = 50;
      if (top + estimatedHeight > window.innerHeight) {
        top = rect.top - estimatedHeight - 4;
      }
      if (top < 0) top = 8;
      setPosition({ top, left, width });
    }
  }, [blockId]);

  useEffect(() => {
    inputRef.current?.focus();
  }, [position]);

  const actionConfig = ACTION_CONFIGS[action] || ACTION_CONFIGS['write'];
  const needsPromptInput = actionConfig.needsInput;
  const autoExecute = !needsPromptInput;

  const execute = useCallback(async (pageContent?: string) => {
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

      const userMessage = actionConfig.buildUserMessage(prompt, pageContent || '');

      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model,
          messages: [{ role: 'user', content: userMessage }],
          promptType: `inline-${action}`,
        }),
      });

      if (!res.ok) {
        setResult('AI 요청 실패');
        setLoading(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) { setLoading(false); return; }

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
          } catch {}
        }
      }

      setResult(text);
    } catch {
      setResult('네트워크 오류');
    }
    setLoading(false);
  }, [action, prompt]);

  // Auto-execute for actions that don't need user input
  useEffect(() => {
    if (autoExecute) {
      // Gather page context from existing blocks
      const blocks = document.querySelectorAll('[data-block-id] [contenteditable]');
      let pageContent = '';
      blocks.forEach(b => { pageContent += (b.textContent || '') + '\n'; });
      execute(pageContent);
    }
  }, []);

  const handleSubmit = () => {
    if (!prompt.trim() && needsPromptInput) return;
    const blocks = document.querySelectorAll('[data-block-id] [contenteditable]');
    let pageContent = '';
    blocks.forEach(b => { pageContent += (b.textContent || '') + '\n'; });
    execute(pageContent);
  };

  const handleAccept = useCallback(() => {
    if (!result) return;
    // Parse result into blocks and insert after current block
    const lines = result.split('\n').filter(l => l.trim());
    let afterId = blockId;

    for (const line of lines) {
      const trimmed = line.trim();
      let block;

      if (trimmed.startsWith('# ')) {
        block = createBlock('heading', {
          props: { level: 1 },
          content: [{ type: 'text', text: trimmed.slice(2), styles: {} }],
        });
      } else if (trimmed.startsWith('## ')) {
        block = createBlock('heading', {
          props: { level: 2 },
          content: [{ type: 'text', text: trimmed.slice(3), styles: {} }],
        });
      } else if (trimmed.startsWith('### ')) {
        block = createBlock('heading', {
          props: { level: 3 },
          content: [{ type: 'text', text: trimmed.slice(4), styles: {} }],
        });
      } else if (trimmed.startsWith('- [ ] ') || trimmed.startsWith('- [x] ')) {
        block = createBlock('checkListItem', {
          props: { checked: trimmed.startsWith('- [x] ') },
          content: [{ type: 'text', text: trimmed.slice(6), styles: {} }],
        });
      } else if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
        block = createBlock('bulletListItem', {
          content: [{ type: 'text', text: trimmed.slice(2), styles: {} }],
        });
      } else if (/^\d+\.\s/.test(trimmed)) {
        block = createBlock('numberedListItem', {
          content: [{ type: 'text', text: trimmed.replace(/^\d+\.\s/, ''), styles: {} }],
        });
      } else if (trimmed.startsWith('> ')) {
        block = createBlock('quote', {
          content: [{ type: 'text', text: trimmed.slice(2), styles: {} }],
        });
      } else {
        block = createBlock('paragraph', {
          content: [{ type: 'text', text: trimmed, styles: {} }],
        });
      }

      dispatch({ type: 'INSERT_BLOCK_AFTER', afterId, block });
      afterId = block.id;
    }

    onClose();
  }, [result, blockId, dispatch, onClose]);

  if (!position) return null;

  return (
    <div
      ref={containerRef}
      className="quilt-ai-prompt-input"
      style={{ top: position.top, left: position.left, width: position.width }}
    >
      {!autoExecute && !loading && !result && (
        <div className="quilt-ai-prompt-row">
          <input
            ref={inputRef}
            className="quilt-ai-prompt-field"
            placeholder={actionConfig.placeholder}
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); handleSubmit(); }
              if (e.key === 'Escape') onClose();
              if (e.key === 'Backspace' && !prompt) { e.preventDefault(); onClose(); }
            }}
          />
          <button
            className="quilt-ai-prompt-submit"
            onClick={handleSubmit}
            disabled={!prompt.trim()}
          >
            실행
          </button>
          <button className="quilt-ai-prompt-close" onClick={onClose} title="닫기">
            <X size={14} />
          </button>
        </div>
      )}
      {loading && (
        <div className="quilt-ai-loading">
          <span className="ai-tool-spinner" />
          AI 생성 중...
          <button className="quilt-ai-prompt-close" onClick={onClose} title="닫기">
            <X size={14} />
          </button>
        </div>
      )}
      {result && (
        <div className="quilt-ai-result">
          <div className="quilt-ai-result-text">{result}</div>
          <div className="quilt-ai-result-actions">
            <button className="quilt-ai-accept" onClick={handleAccept}>삽입</button>
            <button className="quilt-ai-reject" onClick={onClose}>취소</button>
          </div>
        </div>
      )}
    </div>
  );
}
