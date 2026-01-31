import { useState, useRef, useEffect, useCallback } from 'react';
import { useEditorContext } from './EditorContext';

const AI_ACTIONS = [
  { id: 'improve', label: '글쓰기 개선', prompt: '다음 텍스트의 글쓰기를 개선해주세요. 더 자연스럽고 명확하게 다듬어주세요:' },
  { id: 'fix', label: '맞춤법 교정', prompt: '다음 텍스트의 맞춤법과 문법을 교정해주세요:' },
  { id: 'shorter', label: '더 짧게', prompt: '다음 텍스트를 핵심만 남기고 짧게 축약해주세요:' },
  { id: 'longer', label: '더 길게', prompt: '다음 텍스트를 더 상세하고 풍부하게 확장해주세요:' },
  { id: 'summarize', label: '요약', prompt: '다음 텍스트를 요약해주세요:' },
  { id: 'explain', label: '설명', prompt: '다음 텍스트를 쉽게 풀어서 설명해주세요:' },
  { id: 'translate-en', label: '영어로 번역', prompt: '다음 텍스트를 영어로 번역해주세요:' },
  { id: 'translate-ko', label: '한국어로 번역', prompt: '다음 텍스트를 한국어로 번역해주세요:' },
  { id: 'translate-ja', label: '일본어로 번역', prompt: '다음 텍스트를 일본어로 번역해주세요:' },
];

export function AiToolbar() {
  const { aiToolbar, closeAiToolbar, dispatch } = useEditorContext();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!aiToolbar) return;
    setResult(null);
    setLoading(false);
  }, [aiToolbar]);

  // Close on outside click
  useEffect(() => {
    if (!aiToolbar) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeAiToolbar();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [aiToolbar, closeAiToolbar]);

  const handleAction = useCallback(async (action: typeof AI_ACTIONS[0]) => {
    if (!aiToolbar || loading) return;
    setLoading(true);
    setResult(null);

    try {
      // Get available models first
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

      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model,
          messages: [{ role: 'user', content: `${action.prompt}\n\n${aiToolbar.selectedText}` }],
          promptType: 'inline',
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
  }, [aiToolbar, loading]);

  const handleAccept = useCallback(() => {
    if (!aiToolbar || !result) return;
    // Replace block content with result
    dispatch({
      type: 'UPDATE_BLOCK_CONTENT',
      id: aiToolbar.blockId,
      content: [{ type: 'text', text: result, styles: {} }],
    });
    closeAiToolbar();
  }, [aiToolbar, result, dispatch, closeAiToolbar]);

  const handleReject = useCallback(() => {
    closeAiToolbar();
  }, [closeAiToolbar]);

  if (!aiToolbar) return null;

  return (
    <div
      ref={menuRef}
      className="quilt-ai-toolbar"
      style={{ top: aiToolbar.y, left: aiToolbar.x }}
    >
      {result ? (
        <div className="quilt-ai-result">
          <div className="quilt-ai-result-text">{result}</div>
          <div className="quilt-ai-result-actions">
            <button className="quilt-ai-accept" onClick={handleAccept}>교체</button>
            <button className="quilt-ai-reject" onClick={handleReject}>취소</button>
          </div>
        </div>
      ) : loading ? (
        <div className="quilt-ai-loading">
          <span className="ai-tool-spinner" />
          AI 처리 중...
        </div>
      ) : (
        <>
          <div className="quilt-ai-toolbar-label">AI 액션</div>
          {AI_ACTIONS.map(action => (
            <div
              key={action.id}
              className="quilt-ai-toolbar-item"
              onMouseDown={e => {
                e.preventDefault();
                handleAction(action);
              }}
            >
              {action.label}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
