import type { ProviderMessage } from '../domain';
/**
 * AI Library - Multi-provider AI streaming and configuration.
 *
 * Supports Anthropic, OpenAI, xAI (Grok), and Google Gemini APIs.
 * Handles streaming responses, tool calling, and model management.
 */
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
const { readNamespace } = require('./db.ts') as import('./db.ts').Module;

/** Directory containing system prompt templates. */
const PROMPTS_DIR = path.join(__dirname, '..', 'prompts');

/** Hard timeout applied to a single provider streaming request. */
const PROVIDER_TIMEOUT_MS = 120000;

/**
 * Logs verbose AI diagnostics when AI_DEBUG is enabled.
 *
 * Tool arguments and tool results contain private note content, so they are
 * never logged unless the operator explicitly opts in.
 *
 * @param {...*} args - Values to log
 * @return {void}
 */
function aiDebug(...args: any[]) {
  if (process.env.AI_DEBUG === '1' || process.env.AI_DEBUG === 'true') {
    console.log(...args);
  }
}

// ── Config ──

/** Reads AI configuration from storage. */
function readConfig() {
  return readNamespace('ai-config', {});
}

/**
 * Gets API key for a provider.
 *
 * @param {string} provider - Provider name
 * @return {string|null} API key or null
 */
function getApiKey(provider: string) {
  const config = readConfig();
  return config[provider]?.key || null;
}

// ── Prompts ──

/**
 * Loads a system prompt template by name.
 *
 * @param {string} name - Prompt template name (without .md extension)
 * @return {string} Prompt content or empty string
 */
function getPrompt(name: string) {
  const file = path.resolve(PROMPTS_DIR, `${name}.md`);
  if (!file.startsWith(PROMPTS_DIR + path.sep)) {
    console.warn('[AI] Prompt path outside prompts directory rejected:', name);
    return '';
  }
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    console.warn('[AI] Prompt template not found:', name);
    return '';
  }
}

/**
 * Allowlist of client supplied prompt types mapped to template names.
 *
 * Client input is never used to build a filesystem path directly; only the
 * values of this map ever reach getPrompt.
 */
const PROMPT_ALLOWLIST = {
  chat: 'chat',
  'inline-write': 'inline/write',
  'inline-continue': 'inline/continue',
  'inline-summarize': 'inline/summarize',
  'inline-brainstorm': 'inline/brainstorm',
  'inline-action-items': 'inline/action-items',
  'inline-table': 'inline/table',
  'inline-flowchart': 'inline/flowchart',
  'toolbar-improve': 'toolbar/improve',
  'toolbar-fix': 'toolbar/fix',
  'toolbar-shorter': 'toolbar/shorter',
  'toolbar-longer': 'toolbar/longer',
  'toolbar-summarize': 'toolbar/summarize',
  'toolbar-explain': 'toolbar/explain',
  'toolbar-custom': 'toolbar/custom',
  'toolbar-translate': 'toolbar/translate',
  // The toolbar client turns the first hyphen of an action id into a slash,
  // so these variants arrive for the translate and action-items actions.
  'toolbar-translate/en': 'toolbar/translate',
  'toolbar-translate/ko': 'toolbar/translate',
  'toolbar-translate/ja': 'toolbar/translate',
  'toolbar-action/items': 'inline/action-items',
  'toolbar-action-items': 'inline/action-items',
};

/**
 * Resolves a client supplied prompt type to an allowlisted template name.
 *
 * @param {string} promptType - Prompt type sent by the client
 * @return {string|null} Template name, or null when not allowlisted
 */
function resolvePromptName(promptType: string) {
  if (promptType === undefined || promptType === null || promptType === '') return 'chat';
  if (typeof promptType !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(PROMPT_ALLOWLIST, promptType)
    ? PROMPT_ALLOWLIST[promptType]
    : null;
}

// ── Model Registry ──

/**
 * JSON schema for toolbar structured output.
 *
 * Strict compliant: every object declares additionalProperties:false and lists
 * all of its properties in required. Gemini receives it through toGeminiSchema,
 * the other providers receive it through buildJsonSchemaInstruction.
 */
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
        required: ['bold', 'italic', 'strikethrough', 'code', 'underline'],
        additionalProperties: false,
      },
    },
    required: ['type', 'text', 'styles'],
    additionalProperties: false,
  },
};

/**
 * Strips keywords the Gemini Schema type does not define.
 *
 * Gemini rejects unknown schema fields, so additionalProperties has to be
 * removed before the schema is used as a responseSchema.
 *
 * @param {*} schema - JSON schema fragment
 * @return {*} Gemini compatible schema fragment
 */
function toGeminiSchema(schema: any) {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'additionalProperties') continue;
    result[key] = toGeminiSchema(value);
  }
  return result;
}

/**
 * Builds a system prompt suffix that enforces JSON-only output.
 *
 * Used for providers where a schema cannot be attached to the request.
 *
 * @param {Object} schema - JSON schema the answer must satisfy
 * @return {string} Prompt suffix
 */
function buildJsonSchemaInstruction(schema: any) {
  return (
    '\n\n## 출력 형식 (필수)\n' +
    '아래 JSON 스키마를 만족하는 JSON 값 하나만 출력하세요.\n' +
    '설명, 인사말, 코드 블록 표시(```) 없이 JSON만 응답합니다.\n' +
    `${JSON.stringify(schema)}\n`
  );
}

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
 * @return {Array} Providers with their available models
 */
function getAvailableModels(): any[] {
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
    if (info.models.some((m) => m.id === modelId)) return provider;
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
 * @param {AbortSignal} signal - Abort signal for the request
 * @return {Object} Stream result with provider info
 */
async function streamAnthropic(
  apiKey: string,
  model: string,
  messages: any[],
  systemPrompt: string,
  tools: any[],
  thinking: boolean = false,
  jsonSchema: any = null,
  signal: AbortSignal = undefined,
): Promise<Record<string, any>> {
  // The Messages API on anthropic-version 2023-06-01 rejects unknown top level
  // fields, so the schema is enforced through the system prompt instead of a
  // structured output field.
  const system = jsonSchema
    ? `${systemPrompt}${buildJsonSchemaInstruction(jsonSchema)}`
    : systemPrompt;

  const body: Record<string, unknown> = {
    model,
    max_tokens: thinking ? 16000 : 4096,
    system,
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

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const err = await res.text();
    console.error(`[AI] Anthropic API error ${res.status}:`, err);
    throw new Error(`Anthropic API error ${res.status}`);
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
 * @param {AbortSignal} signal - Abort signal for the request
 * @return {Object} Stream result with provider info
 */
async function streamOpenAI(
  apiKey: string,
  model: string,
  messages: any[],
  systemPrompt: string,
  tools: any[],
  baseUrl: string = 'https://api.openai.com/v1',
  jsonSchema: any = null,
  signal: AbortSignal = undefined,
): Promise<Record<string, any>> {
  // Strict structured output requires an object at the schema root, but the
  // editor expects a bare JSON array, so the schema goes into the prompt.
  const system = jsonSchema
    ? `${systemPrompt}${buildJsonSchemaInstruction(jsonSchema)}`
    : systemPrompt;

  const oaiMessages: ProviderMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'tool') {
      oaiMessages.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content });
    } else if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      // Assistant turn that requested tools: every tool message needs it
      oaiMessages.push({ role: 'assistant', content: m.content ?? null, tool_calls: m.tool_calls });
    } else if (typeof m.content === 'string') {
      oaiMessages.push({ role: m.role, content: m.content });
    } else if (Array.isArray(m.content)) {
      // Handle tool results for OpenAI
      for (const block of m.content) {
        if (block.type === 'tool_result') {
          oaiMessages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: block.content,
          });
        }
      }
    }
  }

  const body: Record<string, unknown> = {
    model,
    messages: oaiMessages,
    stream: true,
  };
  if (tools && tools.length > 0) body.tools = tools;

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const err = await res.text();
    console.error(`[AI] OpenAI API error ${res.status}:`, err);
    throw new Error(`OpenAI API error ${res.status}`);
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
 * @param {AbortSignal} signal - Abort signal for the request
 * @return {AsyncGenerator} Yields parsed events
 */
async function* streamGeminiSDK(
  apiKey: string,
  model: string,
  messages: any[],
  systemPrompt: string,
  tools: any[],
  thinking: boolean = false,
  jsonSchema: any = null,
  signal: AbortSignal = undefined,
) {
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

  const config: Record<string, unknown> = {
    systemInstruction: systemPrompt,
  };
  if (signal) config.abortSignal = signal;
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
    config.responseSchema = toGeminiSchema(jsonSchema);
  }

  const response = await ai.models.generateContentStream({
    model,
    contents,
    config,
  });

  for await (const chunk of response) {
    if (signal?.aborted) return;
    for (const candidate of chunk.candidates || []) {
      for (const part of candidate.content?.parts || []) {
        if (part.thought) {
          yield { type: 'thinking', text: part.text };
        } else if (part.text) {
          yield { type: 'token', text: part.text };
        }
        if (part.functionCall) {
          yield {
            type: 'tool_start',
            id: `gemini_${Date.now()}`,
            name: part.functionCall.name,
            rawFunctionCall: part.functionCall,
          };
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
  // OpenAI streams parallel tool calls interleaved, keyed by tc.index.
  const openaiToolCalls = new Map();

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
              yield {
                type: 'tool_start',
                id: json.content_block.id,
                name: json.content_block.name,
              };
            } else if (json.content_block?.type === 'thinking') {
              yield { type: 'thinking_start' };
            } else if (json.content_block?.type === 'redacted_thinking') {
              yield { type: 'redacted_thinking', data: json.content_block.data };
            }
          } else if (json.type === 'content_block_delta') {
            if (json.delta?.type === 'thinking_delta') {
              yield { type: 'thinking', text: json.delta.thinking };
            } else if (json.delta?.type === 'signature_delta') {
              yield { type: 'thinking_signature', signature: json.delta.signature };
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
            // Accumulate per index: parallel calls interleave in one stream.
            for (const tc of choice.delta.tool_calls) {
              const index = typeof tc.index === 'number' ? tc.index : 0;
              let pending = openaiToolCalls.get(index);
              if (!pending) {
                pending = { id: '', name: '', args: '' };
                openaiToolCalls.set(index, pending);
              }
              if (tc.id) pending.id = tc.id;
              if (tc.function?.name) pending.name += tc.function.name;
              if (tc.function?.arguments) pending.args += tc.function.arguments;
            }
          }
          if (choice.finish_reason && openaiToolCalls.size > 0) {
            // Emit each accumulated call as its own delimited block.
            for (const [index, pending] of openaiToolCalls) {
              if (!pending.name) continue;
              yield { type: 'tool_start', id: pending.id || `call_${index}`, name: pending.name };
              if (pending.args) yield { type: 'tool_delta', json: pending.args };
              yield { type: 'block_stop' };
            }
            openaiToolCalls.clear();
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
              yield {
                type: 'tool_start',
                id: `gemini_${Date.now()}`,
                name: part.functionCall.name,
                rawFunctionCall: part.functionCall,
              };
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
 * @param {Object} options.jsonSchema - JSON schema for structured output
 * @param {AbortSignal} options.signal - Cancels the run when the client leaves
 */
async function streamChat({
  provider,
  model,
  messages,
  systemPrompt,
  tools,
  onEvent,
  executeTool,
  userId,
  thinking = false,
  jsonSchema = null,
  signal = null,
}) {
  const apiKey = getApiKey(provider);
  if (!apiKey) throw new Error(`${provider} API 키가 설정되지 않았습니다.`);

  // A hung provider must not hold the request open forever.
  const timeoutSignal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
  const runSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let currentMessages = [...messages];
  let iterations = 0;
  const maxIterations = 5;

  while (iterations < maxIterations) {
    if (runSignal.aborted) break;
    iterations++;

    let eventSource;
    switch (provider) {
      case 'anthropic': {
        const streamResult = await streamAnthropic(
          apiKey,
          model,
          currentMessages,
          systemPrompt,
          tools?.anthropic,
          thinking,
          jsonSchema,
          runSignal,
        );
        eventSource = parseSSE(streamResult.stream, streamResult.provider);
        break;
      }
      case 'openai': {
        const streamResult = await streamOpenAI(
          apiKey,
          model,
          currentMessages,
          systemPrompt,
          tools?.openai,
          'https://api.openai.com/v1',
          jsonSchema,
          runSignal,
        );
        eventSource = parseSSE(streamResult.stream, streamResult.provider);
        break;
      }
      case 'xai': {
        const streamResult = await streamOpenAI(
          apiKey,
          model,
          currentMessages,
          systemPrompt,
          tools?.openai,
          'https://api.x.ai/v1',
          jsonSchema,
          runSignal,
        );
        eventSource = parseSSE(streamResult.stream, streamResult.provider);
        break;
      }
      case 'gemini':
        eventSource = streamGeminiSDK(
          apiKey,
          model,
          currentMessages,
          systemPrompt,
          tools?.gemini,
          thinking,
          jsonSchema,
          runSignal,
        );
        break;
      default:
        throw new Error(`지원하지 않는 프로바이더: ${provider}`);
    }

    let fullText = '';
    let currentToolId = null;
    let currentToolName = null;
    let currentToolRaw = null;
    let toolArgJson = '';
    let currentThinking = null;
    const thinkingBlocks = [];
    const toolCalls = [];
    let hasToolUse = false;

    for await (const event of eventSource) {
      switch (event.type) {
        case 'token':
          fullText += event.text;
          onEvent({ type: 'token', text: event.text });
          break;

        case 'thinking_start':
          currentThinking = { type: 'thinking', thinking: '', signature: '' };
          break;

        case 'thinking':
          if (currentThinking) currentThinking.thinking += event.text;
          onEvent({ type: 'thinking', text: event.text });
          break;

        case 'thinking_signature':
          if (currentThinking) currentThinking.signature = event.signature;
          break;

        case 'redacted_thinking':
          thinkingBlocks.push({ type: 'redacted_thinking', data: event.data });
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
          if (currentThinking) {
            // Only signed blocks can be replayed to the Messages API.
            if (currentThinking.signature) thinkingBlocks.push(currentThinking);
            currentThinking = null;
          }
          if (currentToolId && currentToolName) {
            let args = {};
            try {
              args = JSON.parse(toolArgJson);
            } catch {}
            toolCalls.push({
              id: currentToolId,
              name: currentToolName,
              args,
              rawFunctionCall: currentToolRaw,
            });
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
            try {
              args = JSON.parse(toolArgJson);
            } catch {}
            toolCalls.push({
              id: currentToolId,
              name: currentToolName,
              args,
              rawFunctionCall: currentToolRaw,
            });
            currentToolId = null;
            currentToolName = null;
            currentToolRaw = null;
            toolArgJson = '';
          }
          break;
      }
    }

    if (runSignal.aborted) break;

    // If there were tool calls, execute them and continue the loop
    aiDebug('[Tool Check]', {
      hasToolUse,
      toolCallsCount: toolCalls.length,
      hasExecuteTool: !!executeTool,
    });
    if (hasToolUse && toolCalls.length > 0 && executeTool) {
      const toolResults = [];
      for (const tc of toolCalls) {
        // Tool arguments and results contain private note content: never log them.
        aiDebug('[Executing Tool]', tc.name);
        onEvent({ type: 'tool_exec', name: tc.name, args: tc.args });
        const result = executeTool(tc.name, tc.args, userId);
        toolResults.push({ id: tc.id, name: tc.name, result });
        onEvent({ type: 'tool_result', name: tc.name, result });
      }

      // Append assistant message + tool results based on provider
      if (provider === 'anthropic') {
        const assistantContent = [];
        // Thinking blocks must precede tool_use when thinking is enabled.
        if (thinking) assistantContent.push(...thinkingBlocks);
        if (fullText) assistantContent.push({ type: 'text', text: fullText });
        for (const tc of toolCalls) {
          assistantContent.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
        }
        currentMessages.push({ role: 'assistant', content: assistantContent });

        const toolResultContent = toolResults.map((tr) => ({
          type: 'tool_result',
          tool_use_id: tr.id,
          content: tr.result,
        }));
        currentMessages.push({ role: 'user', content: toolResultContent });
      } else {
        // OpenAI / xAI
        if (provider === 'openai' || provider === 'xai') {
          const toolCallsFormatted = toolCalls.map((tc) => ({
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
            modelParts.push({
              functionCall: tc.rawFunctionCall || { name: tc.name, args: tc.args },
            });
          }
          currentMessages.push({ role: 'assistant', content: modelParts });

          const responseParts = toolResults.map((tr) => ({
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

  if (!runSignal.aborted) onEvent({ type: 'done' });
}

const publicApi = {
  readConfig,
  getApiKey,
  getPrompt,
  resolvePromptName,
  getAvailableModels,
  getProviderForModel,
  streamChat,
  MODEL_REGISTRY,
  PROMPT_ALLOWLIST,
  TOOLBAR_JSON_SCHEMA,
};
module.exports = publicApi;
export type Module = typeof publicApi;
