/**
 * AI Library - Multi-provider AI streaming and configuration.
 *
 * Supports Anthropic, OpenAI, xAI (Grok), and Google Gemini APIs.
 * Handles streaming responses, tool calling, and model management.
 */
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

/** Path to AI configuration file with API keys. */
const AI_CONFIG_FILE = path.join(__dirname, '..', 'data', 'ai-config.json');

/** Directory containing system prompt templates. */
const PROMPTS_DIR = path.join(__dirname, '..', 'prompts');

// ── Config ──

/** Reads AI configuration from storage. */
function readConfig() {
  try { return JSON.parse(fs.readFileSync(AI_CONFIG_FILE, 'utf-8')); }
  catch { return {}; }
}

/**
 * Gets API key for a provider.
 *
 * @param {string} provider - Provider name
 * @returns {string|null} API key or null
 */
function getApiKey(provider) {
  const config = readConfig();
  return config[provider]?.key || null;
}

// ── Prompts ──

/**
 * Loads a system prompt template by name.
 *
 * @param {string} name - Prompt template name (without .md extension)
 * @returns {string} Prompt content or empty string
 */
function getPrompt(name) {
  const file = path.resolve(PROMPTS_DIR, `${name}.md`);
  if (!file.startsWith(PROMPTS_DIR)) return '';
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return '';
  }
}

// ── Model Registry ──

/** JSON schema for toolbar structured output (Gemini). */
const TOOLBAR_JSON_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['text'] },
      text: { type: 'string' },
      styles: {
        type: 'object',
        properties: {
          bold: { type: 'boolean' },
          italic: { type: 'boolean' },
          strikethrough: { type: 'boolean' },
          code: { type: 'boolean' },
          underline: { type: 'boolean' },
        },
      },
    },
    required: ['type', 'text', 'styles'],
  },
};

/** Available AI models by provider. */
const MODEL_REGISTRY = {
  anthropic: {
    name: 'Anthropic',
    models: [
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', supportsThinking: true },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', supportsThinking: true },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', supportsThinking: true },
      { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', supportsThinking: true },
      { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', supportsThinking: true },
      { id: 'claude-opus-4-0', name: 'Claude Opus 4', supportsThinking: true },
      { id: 'claude-sonnet-4-0', name: 'Claude Sonnet 4', supportsThinking: true },
      { id: 'claude-3-7-sonnet-latest', name: 'Claude Sonnet 3.7', supportsThinking: true },
    ],
  },
  openai: {
    name: 'OpenAI',
    models: [
      { id: 'gpt-4o', name: 'GPT-4o', supportsThinking: false },
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini', supportsThinking: false },
    ],
  },
  xai: {
    name: 'xAI (Grok)',
    models: [
      { id: 'grok-3', name: 'Grok 3', supportsThinking: false },
      { id: 'grok-3-mini', name: 'Grok 3 Mini', supportsThinking: false },
    ],
  },
  gemini: {
    name: 'Google (Gemini)',
    models: [
      { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash', supportsThinking: true },
      { id: 'gemini-3-pro-preview', name: 'Gemini 3 Pro', supportsThinking: true },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', supportsThinking: true },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', supportsThinking: true },
    ],
  },
};

/**
 * Gets available models based on configured API keys.
 *
 * @returns {Array} Providers with their available models
 */
function getAvailableModels() {
  const config = readConfig();
  const result = [];
  for (const [provider, info] of Object.entries(MODEL_REGISTRY)) {
    if (config[provider]?.key) {
      result.push({
        provider,
        name: info.name,
        models: info.models,
      });
    }
  }
  return result;
}

function getProviderForModel(modelId) {
  for (const [provider, info] of Object.entries(MODEL_REGISTRY)) {
    if (info.models.some(m => m.id === modelId)) return provider;
  }
  return null;
}

// ── Provider Adapters ──

/**
 * Streams a chat completion from Anthropic API.
 *
 * @param {string} apiKey - Anthropic API key
 * @param {string} model - Model ID
 * @param {Array} messages - Conversation messages
 * @param {string} systemPrompt - System prompt
 * @param {Array} tools - Tool definitions
 * @param {boolean} thinking - Enable extended thinking
 * @param {Object} jsonSchema - Optional JSON schema for structured output
 * @returns {Object} Stream result with provider info
 */
async function streamAnthropic(apiKey, model, messages, systemPrompt, tools, thinking = false, jsonSchema = null) {
  const body = {
    model,
    max_tokens: thinking ? 16000 : 4096,
    system: systemPrompt,
    messages,
    stream: true,
  };
  if (thinking) {
    body.thinking = {
      type: 'enabled',
      budget_tokens: 8000,
    };
  }
  if (tools && tools.length > 0) body.tools = tools;
  if (jsonSchema) {
    body.output_config = {
      format: {
        type: 'json_schema',
        schema: jsonSchema,
      },
    };
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Anthropic API error ${res.status}: ${err}`);
  }
  return { stream: res.body, provider: 'anthropic' };
}

/**
 * Streams a chat completion from OpenAI-compatible API.
 *
 * @param {string} apiKey - API key
 * @param {string} model - Model ID
 * @param {Array} messages - Conversation messages
 * @param {string} systemPrompt - System prompt
 * @param {Array} tools - Tool definitions
 * @param {string} baseUrl - API base URL
 * @param {Object} jsonSchema - Optional JSON schema for structured output
 * @returns {Object} Stream result with provider info
 */
async function streamOpenAI(apiKey, model, messages, systemPrompt, tools, baseUrl = 'https://api.openai.com/v1', jsonSchema = null) {
  const oaiMessages = [{ role: 'system', content: systemPrompt }];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      oaiMessages.push({ role: m.role, content: m.content });
    } else if (Array.isArray(m.content)) {
      // Handle tool results for OpenAI
      for (const block of m.content) {
        if (block.type === 'tool_result') {
          oaiMessages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.content });
        }
      }
    }
  }

  const body = {
    model,
    messages: oaiMessages,
    stream: true,
  };
  if (tools && tools.length > 0) body.tools = tools;
  if (jsonSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: 'toolbar_response',
        strict: true,
        schema: jsonSchema,
      },
    };
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`OpenAI API error ${res.status}: ${err}`);
  }
  return { stream: res.body, provider: 'openai' };
}

/**
 * Streams a chat completion from Gemini API using @google/genai SDK.
 *
 * @param {string} apiKey - Gemini API key
 * @param {string} model - Model ID
 * @param {Array} messages - Conversation messages
 * @param {string} systemPrompt - System prompt
 * @param {Array} tools - Tool definitions
 * @param {boolean} thinking - Enable thinking mode
 * @param {Object} jsonSchema - Optional JSON schema for structured output
 * @returns {AsyncGenerator} Yields parsed events
 */
async function* streamGeminiSDK(apiKey, model, messages, systemPrompt, tools, thinking = false, jsonSchema = null) {
  const ai = new GoogleGenAI({ apiKey });

  const contents = [];
  for (const m of messages) {
    if (typeof m.content === 'string' && m.content.trim()) {
      contents.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      });
    } else if (Array.isArray(m.content)) {
      const parts = [];
      for (const block of m.content) {
        if (block.type === 'tool_result') {
          parts.push({
            functionResponse: {
              name: block.tool_name || 'unknown',
              response: { result: block.content },
            },
          });
        } else if (block.functionCall) {
          parts.push({ functionCall: block.functionCall });
        } else if (block.functionResponse) {
          parts.push({ functionResponse: block.functionResponse });
        } else if (block.text) {
          parts.push({ text: block.text });
        }
      }
      if (parts.length > 0) {
        contents.push({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts,
        });
      }
    }
  }

  if (contents.length === 0) {
    throw new Error('메시지 내용이 비어있습니다.');
  }

  const config = {
    systemInstruction: systemPrompt,
  };
  if (thinking) {
    config.thinkingConfig = {
      includeThoughts: true,
    };
  }
  if (tools && tools.length > 0) {
    config.tools = tools;
  }
  if (jsonSchema) {
    config.responseMimeType = 'application/json';
    config.responseSchema = jsonSchema;
  }

  const response = await ai.models.generateContentStream({
    model,
    contents,
    config,
  });

  for await (const chunk of response) {
    for (const candidate of chunk.candidates || []) {
      for (const part of candidate.content?.parts || []) {
        if (part.thought) {
          yield { type: 'thinking', text: part.text };
        } else if (part.text) {
          yield { type: 'token', text: part.text };
        }
        if (part.functionCall) {
          yield { type: 'tool_start', id: `gemini_${Date.now()}`, name: part.functionCall.name, rawFunctionCall: part.functionCall };
          yield { type: 'tool_delta', json: JSON.stringify(part.functionCall.args) };
          yield { type: 'tool_use_stop' };
        }
      }
    }
  }
}

// ── Unified Stream Handler ──

async function* parseSSE(stream, provider) {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') return;

      try {
        const json = JSON.parse(data);

        if (provider === 'anthropic') {
          if (json.type === 'content_block_start') {
            if (json.content_block?.type === 'tool_use') {
              yield { type: 'tool_start', id: json.content_block.id, name: json.content_block.name };
            }
          } else if (json.type === 'content_block_delta') {
            if (json.delta?.type === 'thinking_delta') {
              yield { type: 'thinking', text: json.delta.thinking };
            } else if (json.delta?.type === 'text_delta') {
              yield { type: 'token', text: json.delta.text };
            } else if (json.delta?.type === 'input_json_delta') {
              yield { type: 'tool_delta', json: json.delta.partial_json };
            }
          } else if (json.type === 'content_block_stop') {
            yield { type: 'block_stop' };
          } else if (json.type === 'message_delta') {
            if (json.delta?.stop_reason === 'tool_use') {
              yield { type: 'tool_use_stop' };
            }
          }
        } else if (provider === 'openai') {
          const choice = json.choices?.[0];
          if (!choice) continue;
          if (choice.delta?.content) {
            yield { type: 'token', text: choice.delta.content };
          }
          if (choice.delta?.tool_calls) {
            for (const tc of choice.delta.tool_calls) {
              if (tc.function?.name) {
                yield { type: 'tool_start', id: tc.id, name: tc.function.name };
              }
              if (tc.function?.arguments) {
                yield { type: 'tool_delta', json: tc.function.arguments };
              }
            }
          }
          if (choice.finish_reason === 'tool_calls') {
            yield { type: 'tool_use_stop' };
          }
        } else if (provider === 'gemini') {
          const candidate = json.candidates?.[0];
          if (!candidate) continue;
          for (const part of candidate.content?.parts || []) {
            if (part.thought && part.text) {
              yield { type: 'thinking', text: part.text };
            } else if (part.text) {
              yield { type: 'token', text: part.text };
            }
            if (part.functionCall) {
              yield { type: 'tool_start', id: `gemini_${Date.now()}`, name: part.functionCall.name, rawFunctionCall: part.functionCall };
              yield { type: 'tool_delta', json: JSON.stringify(part.functionCall.args) };
              yield { type: 'tool_use_stop' };
            }
          }
        }
      } catch {
        // Skip malformed JSON
      }
    }
  }
}

/**
 * Main streaming function with automatic tool call handling.
 *
 * Streams AI responses and automatically executes tool calls,
 * continuing the conversation loop until completion.
 *
 * @param {Object} options - Chat options
 * @param {string} options.provider - AI provider name
 * @param {string} options.model - Model ID
 * @param {Array} options.messages - Conversation messages
 * @param {string} options.systemPrompt - System prompt
 * @param {Object} options.tools - Tool definitions by provider
 * @param {Function} options.onEvent - Event callback for streaming
 * @param {Function} options.executeTool - Tool execution function
 * @param {string} options.userId - User ID for tool execution
 * @param {boolean} options.thinking - Enable extended thinking
 * @param {Object} options.jsonSchema - JSON schema for structured output (Gemini only)
 */
async function streamChat({ provider, model, messages, systemPrompt, tools, onEvent, executeTool, userId, thinking = false, jsonSchema = null }) {
  const apiKey = getApiKey(provider);
  if (!apiKey) throw new Error(`${provider} API 키가 설정되지 않았습니다.`);

  let currentMessages = [...messages];
  let iterations = 0;
  const maxIterations = 5;

  while (iterations < maxIterations) {
    iterations++;

    let eventSource;
    switch (provider) {
      case 'anthropic': {
        const streamResult = await streamAnthropic(apiKey, model, currentMessages, systemPrompt, tools?.anthropic, thinking, jsonSchema);
        eventSource = parseSSE(streamResult.stream, streamResult.provider);
        break;
      }
      case 'openai': {
        const streamResult = await streamOpenAI(apiKey, model, currentMessages, systemPrompt, tools?.openai, 'https://api.openai.com/v1', jsonSchema);
        eventSource = parseSSE(streamResult.stream, streamResult.provider);
        break;
      }
      case 'xai': {
        const streamResult = await streamOpenAI(apiKey, model, currentMessages, systemPrompt, tools?.openai, 'https://api.x.ai/v1', jsonSchema);
        eventSource = parseSSE(streamResult.stream, streamResult.provider);
        break;
      }
      case 'gemini':
        eventSource = streamGeminiSDK(apiKey, model, currentMessages, systemPrompt, tools?.gemini, thinking, jsonSchema);
        break;
      default:
        throw new Error(`지원하지 않는 프로바이더: ${provider}`);
    }

    let fullText = '';
    let currentToolId = null;
    let currentToolName = null;
    let currentToolRaw = null;
    let toolArgJson = '';
    const toolCalls = [];
    let hasToolUse = false;

    for await (const event of eventSource) {
      switch (event.type) {
        case 'token':
          fullText += event.text;
          onEvent({ type: 'token', text: event.text });
          break;

        case 'thinking':
          onEvent({ type: 'thinking', text: event.text });
          break;

        case 'tool_start':
          currentToolId = event.id;
          currentToolName = event.name;
          currentToolRaw = event.rawFunctionCall || null;
          toolArgJson = '';
          onEvent({ type: 'tool_start', name: event.name });
          break;

        case 'tool_delta':
          toolArgJson += event.json;
          break;

        case 'block_stop':
          if (currentToolId && currentToolName) {
            let args = {};
            try { args = JSON.parse(toolArgJson); } catch {}
            toolCalls.push({ id: currentToolId, name: currentToolName, args, rawFunctionCall: currentToolRaw });
            currentToolId = null;
            currentToolName = null;
            currentToolRaw = null;
            toolArgJson = '';
          }
          break;

        case 'tool_use_stop':
          hasToolUse = true;
          // For OpenAI/Gemini, capture pending tool call
          if (currentToolId && currentToolName) {
            let args = {};
            try { args = JSON.parse(toolArgJson); } catch {}
            toolCalls.push({ id: currentToolId, name: currentToolName, args, rawFunctionCall: currentToolRaw });
            currentToolId = null;
            currentToolName = null;
            currentToolRaw = null;
            toolArgJson = '';
          }
          break;
      }
    }

    // If there were tool calls, execute them and continue the loop
    console.log('[Tool Check]', { hasToolUse, toolCallsCount: toolCalls.length, hasExecuteTool: !!executeTool });
    if (hasToolUse && toolCalls.length > 0 && executeTool) {
      const toolResults = [];
      for (const tc of toolCalls) {
        console.log('[Executing Tool]', tc.name, tc.args);
        onEvent({ type: 'tool_exec', name: tc.name, args: tc.args });
        const result = executeTool(tc.name, tc.args, userId);
        console.log('[Tool Result]', tc.name, result);
        toolResults.push({ id: tc.id, name: tc.name, result });
        onEvent({ type: 'tool_result', name: tc.name, result });
      }

      // Append assistant message + tool results based on provider
      if (provider === 'anthropic') {
        const assistantContent = [];
        if (fullText) assistantContent.push({ type: 'text', text: fullText });
        for (const tc of toolCalls) {
          assistantContent.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
        }
        currentMessages.push({ role: 'assistant', content: assistantContent });

        const toolResultContent = toolResults.map(tr => ({
          type: 'tool_result',
          tool_use_id: tr.id,
          content: tr.result,
        }));
        currentMessages.push({ role: 'user', content: toolResultContent });
      } else {
        // OpenAI / xAI
        if (provider === 'openai' || provider === 'xai') {
          const toolCallsFormatted = toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          }));
          currentMessages.push({
            role: 'assistant',
            content: fullText || null,
            tool_calls: toolCallsFormatted,
          });
          for (const tr of toolResults) {
            currentMessages.push({
              role: 'tool',
              tool_call_id: tr.id,
              content: tr.result,
            });
          }
        } else if (provider === 'gemini') {
          // Gemini: add model functionCall + user functionResponse
          // Preserve raw functionCall (includes thought_signature required by Gemini API)
          const modelParts = [];
          if (fullText) modelParts.push({ text: fullText });
          for (const tc of toolCalls) {
            modelParts.push({ functionCall: tc.rawFunctionCall || { name: tc.name, args: tc.args } });
          }
          currentMessages.push({ role: 'assistant', content: modelParts });

          const responseParts = toolResults.map(tr => ({
            functionResponse: { name: tr.name, response: { result: tr.result } },
          }));
          currentMessages.push({ role: 'user', content: responseParts });
        }
      }

      fullText = '';
      continue;
    }

    // No more tool calls, done
    break;
  }

  onEvent({ type: 'done' });
}

module.exports = {
  readConfig,
  getApiKey,
  getPrompt,
  getAvailableModels,
  getProviderForModel,
  streamChat,
  MODEL_REGISTRY,
  TOOLBAR_JSON_SCHEMA,
};
