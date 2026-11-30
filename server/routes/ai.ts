/**
 * AI Routes - AI chat streaming and model information endpoints.
 *
 * Provides SSE-based streaming chat with multiple AI providers
 * and dynamic prompt loading based on context type.
 */
const express = require('express');
const ai = require('../lib/ai.ts') as import('../lib/ai.ts').Module;
const aiTools = require('../lib/ai-tools.ts') as import('../lib/ai-tools.ts').Module;

const router = express.Router();

function tr(req: import('express').Request, key: string, params?: Record<string, string | number>) {
  const t = req.t || ((k) => k);
  return t(key, params);
}

/** Maximum characters of page body injected per page. */
const MAX_INJECTED_CHARS = 20000;

/** Note appended when an injected page body is cut short. */
const TRUNCATION_NOTICE = '\n... (truncated)\n';

/** Context boundary markers that injected content must not be able to forge. */
const CONTEXT_MARKERS = ['[시스템 컨텍스트]', '[컨텍스트 끝]', '[SYSTEM CONTEXT]', '[END CONTEXT]'];

/**
 * Escapes a string for literal use inside a regular expression.
 *
 * @param {string} value - Raw string
 * @returns {string} Escaped string
 */
function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches any context boundary marker, in any casing. */
const MARKER_PATTERN = new RegExp(CONTEXT_MARKERS.map(escapeRegExp).join('|'), 'gi');

/**
 * Neutralizes page content before it is pasted between context markers.
 *
 * Page bodies are untrusted: another team member can author text that forges
 * the boundary markers, so the brackets are defanged and the body is capped.
 *
 * @param {*} value - Raw page content
 * @param {string} fallback - Text used when the content is empty
 * @returns {string} Safe, length limited text
 */
function sanitizeInjected(value: any, fallback: string) {
  const raw = typeof value === 'string' ? value : value == null ? '' : String(value);
  if (!raw.trim()) return fallback;

  let text = raw.replace(MARKER_PATTERN, (marker) => `(${marker.slice(1, -1)})`);
  if (text.length > MAX_INJECTED_CHARS) {
    text = text.slice(0, MAX_INJECTED_CHARS) + TRUNCATION_NOTICE;
  }
  return text;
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
function buildContextMessage(
  req: import('express').Request,
  pageContext: any,
  mentionedPages: any[],
) {
  if (!pageContext && (!mentionedPages || mentionedPages.length === 0)) {
    return null;
  }

  let context = tr(req, 'ai.contextHeader');

  if (pageContext) {
    context += tr(req, 'ai.contextCurrentPageTitle');
    context += tr(req, 'ai.contextTitleLine', {
      title: sanitizeInjected(pageContext.title, tr(req, 'ai.untitled')),
    });
    context += tr(req, 'ai.contextIdLine', {
      id: sanitizeInjected(pageContext.id, tr(req, 'ai.unknown')),
    });
    context += tr(req, 'ai.contextContentHeader', {
      content: sanitizeInjected(pageContext.content, tr(req, 'ai.noContent')),
    });
  }

  if (mentionedPages && mentionedPages.length > 0) {
    context += tr(req, 'ai.contextMentionHeader');
    for (const p of mentionedPages) {
      context += tr(req, 'ai.contextMentionTitle', {
        title: sanitizeInjected(p.title, tr(req, 'ai.untitled')),
      });
      context += tr(req, 'ai.contextIdLine', { id: sanitizeInjected(p.id, tr(req, 'ai.unknown')) });
      context += `${sanitizeInjected(p.content, tr(req, 'ai.noContent'))}\n`;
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

  const validMessages = messages.filter(
    (m) => m.content && (typeof m.content === 'string' ? m.content.trim() : true),
  );
  if (validMessages.length === 0) {
    return res.status(400).json({ error: tr(req, 'ai.noValidMessages') });
  }

  // Validate provider has key
  const apiKey = ai.getApiKey(provider);
  if (!apiKey) {
    return res.status(400).json({ error: tr(req, 'ai.apiKeyMissing', { provider }) });
  }

  // Only registered models may be billed to the configured API key
  if (typeof model !== 'string' || ai.getProviderForModel(model) !== provider) {
    return res.status(400).json({ error: tr(req, 'errors.forbidden') });
  }

  // Load appropriate prompt from the server side allowlist
  const promptName = ai.resolvePromptName(promptType);
  if (!promptName) {
    return res.status(400).json({ error: tr(req, 'errors.notFound') });
  }
  const systemPrompt = ai.getPrompt(promptName);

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
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  // Stop the agent loop as soon as the client goes away.
  // req 'close' fires as soon as the parsed body is consumed, so the response
  // side is what actually distinguishes a disconnect from normal completion.
  const controller = new AbortController();
  let clientGone = false;
  const handleDisconnect = () => {
    if (res.writableEnded) return;
    clientGone = true;
    controller.abort();
  };
  res.on('close', handleDisconnect);
  req.on('aborted', handleDisconnect);

  /** Sends an SSE event to the client. */
  const sendSSE = (data) => {
    if (clientGone || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Build chat messages with context at the beginning if available
  const baseMessages = validMessages.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  const chatMessages = contextContent
    ? [{ role: 'user', content: contextContent }, ...baseMessages]
    : baseMessages;

  // Use structured output for toolbar requests (all providers)
  const isToolbar = promptName.startsWith('toolbar/');
  const isInline = promptName.startsWith('inline/');
  const jsonSchema = isToolbar ? ai.TOOLBAR_JSON_SCHEMA : null;

  try {
    await ai.streamChat({
      provider,
      model,
      messages: chatMessages,
      systemPrompt,
      tools: isInline || isToolbar ? null : tools,
      userId: req.userId,
      executeTool: aiTools.executeTool,
      thinking: !!thinking,
      jsonSchema,
      signal: controller.signal,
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
    // Provider error bodies stay server side; the client gets a generic message.
    if (!clientGone) {
      console.error('[AI] Chat stream failed:', err);
      sendSSE({ type: 'error', message: tr(req, 'errors.internal') });
    }
  }

  if (!res.writableEnded) res.end();
});

const publicApi = router;
module.exports = publicApi;
export type Module = typeof publicApi;
