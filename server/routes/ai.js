const express = require('express');
const ai = require('../lib/ai');
const aiTools = require('../lib/ai-tools');

const router = express.Router();

// GET /api/ai/models — 사용 가능한 모델 목록
router.get('/models', (req, res) => {
  res.json({ providers: ai.getAvailableModels() });
});

// POST /api/ai/chat — SSE 스트리밍 채팅
router.post('/chat', async (req, res) => {
  const { provider, model, messages, pageContext, mentionedPages, promptType } = req.body;

  if (!provider || !model || !messages) {
    return res.status(400).json({ error: 'provider, model, messages 필수' });
  }

  // Validate provider has key
  const apiKey = ai.getApiKey(provider);
  if (!apiKey) {
    return res.status(400).json({ error: `${provider} API 키가 설정되지 않았습니다.` });
  }

  // Build system prompt — 툴별 프롬프트 파일 로딩 (prompts/inline/*.md, prompts/toolbar/*.md)
  let basePrompt;
  if (promptType === 'chat') {
    basePrompt = ai.getPrompt('chat');
  } else if (promptType?.startsWith('inline-')) {
    basePrompt = ai.getPrompt('inline/' + promptType.slice(7));
  } else if (promptType?.startsWith('toolbar-')) {
    basePrompt = ai.getPrompt('toolbar/' + promptType.slice(8));
  } else {
    basePrompt = ai.getPrompt('chat');
  }
  let systemPrompt = basePrompt;
  if (pageContext) {
    systemPrompt += `\n\n## 현재 보고 있는 페이지\n페이지 ID: ${pageContext.id || '(알 수 없음)'}\n제목: ${pageContext.title || '(제목 없음)'}\n\n${pageContext.content || '(내용 없음)'}`;
  }
  if (mentionedPages && mentionedPages.length > 0) {
    systemPrompt += '\n\n## 사용자가 멘션한 페이지들';
    for (const p of mentionedPages) {
      systemPrompt += `\n\n### ${p.title || '(제목 없음)'}\n페이지 ID: ${p.id || '(알 수 없음)'}\n\n${p.content || '(내용 없음)'}`;
    }
  }

  // Prepare tools in all formats
  const tools = {
    anthropic: aiTools.toAnthropicTools(),
    openai: aiTools.toOpenAITools(),
    gemini: aiTools.toGeminiTools(),
  };

  // Set up SSE
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const sendSSE = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Convert messages: ensure format matches provider expectations
  const chatMessages = messages.map(m => ({
    role: m.role,
    content: m.content,
  }));

  try {
    await ai.streamChat({
      provider,
      model,
      messages: chatMessages,
      systemPrompt,
      tools: (promptType?.startsWith('inline') || promptType?.startsWith('toolbar')) ? null : tools,
      userId: req.userId,
      executeTool: aiTools.executeTool,
      onEvent: (event) => {
        switch (event.type) {
          case 'token':
            sendSSE({ type: 'token', text: event.text });
            break;
          case 'thinking':
            sendSSE({ type: 'thinking', text: event.text });
            break;
          case 'tool_start':
            sendSSE({ type: 'tool_start', name: event.name });
            break;
          case 'tool_exec':
            sendSSE({ type: 'tool_exec', name: event.name });
            break;
          case 'tool_result':
            sendSSE({ type: 'tool_result', name: event.name });
            break;
          case 'done':
            sendSSE({ type: 'done' });
            break;
        }
      },
    });
  } catch (err) {
    sendSSE({ type: 'error', message: err.message });
  }

  res.end();
});

module.exports = router;
