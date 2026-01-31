import { useState, useRef, useEffect, useCallback } from 'react';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface ProviderInfo {
  provider: string;
  name: string;
  models: { id: string; name: string }[];
}

interface Props {
  mode: 'popup' | 'sidebar';
  onToggleMode: () => void;
  onClose: () => void;
  pageContext?: { title: string; content: string } | null;
}

export function AiChat({ mode, onToggleMode, onClose, pageContext }: Props) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [selectedProvider, setSelectedProvider] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [toolStatus, setToolStatus] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Fetch available models
  useEffect(() => {
    fetch('/api/ai/models')
      .then(r => r.json())
      .then(data => {
        const list: ProviderInfo[] = data.providers || [];
        setProviders(list);
        if (list.length > 0) {
          setSelectedProvider(list[0].provider);
          setSelectedModel(list[0].models[0]?.id || '');
        }
      })
      .catch(() => {});
  }, []);

  // Scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, toolStatus]);

  // Focus input
  useEffect(() => {
    inputRef.current?.focus();
  }, [mode]);

  const handleProviderChange = useCallback((provider: string) => {
    setSelectedProvider(provider);
    const p = providers.find(pr => pr.provider === provider);
    if (p && p.models.length > 0) {
      setSelectedModel(p.models[0].id);
    }
  }, [providers]);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || loading || !selectedProvider || !selectedModel) return;

    const userMsg: Message = { role: 'user', content: text };
    setMessages(prev => [...prev, userMsg]);
    setInput('');
    setLoading(true);
    setToolStatus(null);

    const allMessages = [...messages, userMsg];

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: selectedProvider,
          model: selectedModel,
          messages: allMessages.map(m => ({ role: m.role, content: m.content })),
          pageContext,
          promptType: 'chat',
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'AI 요청 실패' }));
        setMessages(prev => [...prev, { role: 'assistant', content: `오류: ${err.error || '알 수 없는 오류'}` }]);
        setLoading(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) { setLoading(false); return; }

      const decoder = new TextDecoder();
      let assistantText = '';
      let buffer = '';

      setMessages(prev => [...prev, { role: 'assistant', content: '' }]);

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
            switch (data.type) {
              case 'token':
                assistantText += data.text;
                setMessages(prev => {
                  const copy = [...prev];
                  copy[copy.length - 1] = { role: 'assistant', content: assistantText };
                  return copy;
                });
                break;
              case 'tool_start':
                setToolStatus(`${getToolLabel(data.name)}...`);
                break;
              case 'tool_exec':
                setToolStatus(`${getToolLabel(data.name)} 실행 중...`);
                break;
              case 'tool_result':
                setToolStatus(null);
                break;
              case 'error':
                assistantText += `\n\n오류: ${data.message}`;
                setMessages(prev => {
                  const copy = [...prev];
                  copy[copy.length - 1] = { role: 'assistant', content: assistantText };
                  return copy;
                });
                break;
              case 'done':
                break;
            }
          } catch {}
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '네트워크 오류';
      setMessages(prev => [...prev, { role: 'assistant', content: `오류: ${msg}` }]);
    }

    setLoading(false);
    setToolStatus(null);
  }, [input, loading, selectedProvider, selectedModel, messages, pageContext]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }, [handleSend]);

  const handleNewChat = () => {
    setMessages([]);
    setToolStatus(null);
  };

  const currentModels = providers.find(p => p.provider === selectedProvider)?.models || [];

  return (
    <div className={`ai-chat ai-chat-${mode}`}>
      {/* Header */}
      <div className="ai-chat-header">
        <div className="ai-chat-header-left">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M12 2L9.5 9.5 2 12l7.5 2.5L12 22l2.5-7.5L22 12l-7.5-2.5L12 2z" strokeLinejoin="round"/>
          </svg>
          <span className="ai-chat-title">AI</span>
        </div>
        <div className="ai-chat-header-actions">
          <button className="ai-chat-header-btn" onClick={handleNewChat} title="새 대화">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <button className="ai-chat-header-btn" onClick={onToggleMode} title={mode === 'popup' ? '사이드바로 확장' : '팝업으로 축소'}>
            {mode === 'popup' ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <polyline points="4 14 10 14 10 20" />
                <polyline points="20 10 14 10 14 4" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            )}
          </button>
          <button className="ai-chat-header-btn" onClick={onClose} title="닫기">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      {/* Model selector */}
      <div className="ai-model-bar">
        {providers.length === 0 ? (
          <span className="ai-no-key">API 키가 설정되지 않았습니다. 서버 CLI에서 set-key 명령을 사용하세요.</span>
        ) : (
          <>
            <select
              className="ai-model-select"
              value={selectedProvider}
              onChange={e => handleProviderChange(e.target.value)}
            >
              {providers.map(p => (
                <option key={p.provider} value={p.provider}>{p.name}</option>
              ))}
            </select>
            <select
              className="ai-model-select"
              value={selectedModel}
              onChange={e => setSelectedModel(e.target.value)}
            >
              {currentModels.map(m => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          </>
        )}
      </div>

      {/* Messages */}
      <div className="ai-messages">
        {messages.length === 0 && (
          <div className="ai-empty">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.4">
              <path d="M12 2L9.5 9.5 2 12l7.5 2.5L12 22l2.5-7.5L22 12l-7.5-2.5L12 2z" strokeLinejoin="round"/>
            </svg>
            <span>무엇이든 물어보세요</span>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`ai-message ai-message-${m.role}`}>
            <div className="ai-message-content">{m.content || (m.role === 'assistant' && loading ? '...' : '')}</div>
          </div>
        ))}
        {toolStatus && (
          <div className="ai-tool-status">
            <span className="ai-tool-spinner" />
            {toolStatus}
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Input */}
      <div className="ai-input-bar">
        <textarea
          ref={inputRef}
          className="ai-input"
          placeholder="메시지를 입력하세요..."
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={1}
          disabled={providers.length === 0}
        />
        <button
          className="ai-send-btn"
          onClick={handleSend}
          disabled={!input.trim() || loading || providers.length === 0}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
          </svg>
        </button>
      </div>
    </div>
  );
}

function getToolLabel(name: string): string {
  switch (name) {
    case 'search_pages': return '페이지 검색';
    case 'read_page': return '페이지 읽기';
    case 'create_page': return '페이지 생성';
    case 'update_blocks': return '블록 수정';
    default: return name;
  }
}
