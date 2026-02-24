/**
 * AI Routes - AI chat streaming and model information endpoints.
 *
 * Provides SSE-based streaming chat with multiple AI providers
 * and dynamic prompt loading based on context type.
 */
const express = require('express');
const ai = require('../lib/ai');
const aiTools = require('../lib/ai-tools');

const router = express.Router();

function tr(req, key, params) {
  const t = req.t || ((k) => k);
  return t(key, params);
}

/**
 * Builds a context message from page context and mentioned pages.
 * Separates page data from system instructions for cleaner prompts.
 *
 * @param {import('express').Request} req - Express request
 * @param {Object} pageContext - Current page context {id, title, content}
 * @param {Array} mentionedPages - Array of mentioned pages
 * @returns {string|null} Formatted context message or null if no context
 */
function buildContextMessage(req, pageContext, mentionedPages) {
  if (!pageContext && (!mentionedPages || mentionedPages.length === 0)) {
    return null;
  }

  let context = tr(req, 'ai.contextHeader');

  if (pageContext) {
    context += tr(req, 'ai.contextCurrentPageTitle');
    context += tr(req, 'ai.contextTitleLine', { title: pageContext.title || tr(req, 'ai.untitled') });
    context += tr(req, 'ai.contextIdLine', { id: pageContext.id || tr(req, 'ai.unknown') });
    context += tr(req, 'ai.contextContentHeader', { content: pageContext.content || tr(req, 'ai.noContent') });
  }

  if (mentionedPages && mentionedPages.length > 0) {
    context += tr(req, 'ai.contextMentionHeader');
    for (const p of mentionedPages) {
      context += tr(req, 'ai.contextMentionTitle', { title: p.title || tr(req, 'ai.untitled') });
      context += tr(req, 'ai.contextIdLine', { id: p.id || tr(req, 'ai.unknown') });
      context += `${p.content || tr(req, 'ai.noContent')}\n`;
    }
  }

  context += tr(req, 'ai.contextEnd');
  return context;
}

/**
 * GET /api/ai/models
 * Returns available AI models grouped by provider.
 */
router.get('/models', (req, res) => {
  res.json({ providers: ai.getAvailableModels() });
});

/**
 * POST /api/ai/chat
 * SSE streaming chat endpoint.
 *
 * Streams AI responses via Server-Sent Events with support for:
 * - Multiple providers (Anthropic, OpenAI, xAI, Gemini)
 * - Context-aware prompts (chat, inline, toolbar)
 * - Tool calling for page operations
 * - Page context and mentions
 */
router.post('/chat', async (req, res) => {
  const { provider, model, messages, pageContext, mentionedPages, promptType, thinking } = req.body;

  if (!provider || !model || !messages) {
    return res.status(400).json({ error: tr(req, 'ai.requiredFields') });
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: tr(req, 'ai.messagesEmpty') });
  }

  const validMessages = messages.filter(m => m.content && (typeof m.content === 'string' ? m.content.trim() : true));
  if (validMessages.length === 0) {
    return res.status(400).json({ error: tr(req, 'ai.noValidMessages') });
  }

  // Validate provider has key
  const apiKey = ai.getApiKey(provider);
  if (!apiKey) {
    return res.status(400).json({ error: tr(req, 'ai.apiKeyMissing', { provider }) });
  }

  // Load appropriate prompt based on prompt type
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
  const systemPrompt = basePrompt;

  // Build context message separately from system prompt
  const contextContent = buildContextMessage(req, pageContext, mentionedPages);

  // Prepare tools in provider-specific formats
  const tools = {
    anthropic: aiTools.toAnthropicTools(),
    openai: aiTools.toOpenAITools(),
    gemini: aiTools.toGeminiTools(),
  };

  // Set up SSE headers for streaming
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  /** Sends an SSE event to the client. */
  const sendSSE = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Build chat messages with context at the beginning if available
  const baseMessages = validMessages.map(m => ({
    role: m.role,
    content: m.content,
  }));
  const chatMessages = contextContent
    ? [{ role: 'user', content: contextContent }, ...baseMessages]
    : baseMessages;

  // Use structured output for toolbar requests (all providers)
  const isToolbar = promptType?.startsWith('toolbar');
  const jsonSchema = isToolbar ? ai.TOOLBAR_JSON_SCHEMA : null;

  try {
    await ai.streamChat({
      provider,
      model,
      messages: chatMessages,
      systemPrompt,
      tools: (promptType?.startsWith('inline') || isToolbar) ? null : tools,
      userId: req.userId,
      executeTool: aiTools.executeTool,
      thinking: !!thinking,
      jsonSchema,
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
