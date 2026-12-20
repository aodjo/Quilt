/**
 * Provider streaming and the tool-calling loop.
 *
 * All four providers go through raw fetch rather than a vendor SDK: three of
 * them already did in the Express version, and doing Gemini the same way keeps
 * one code path and adds no dependency to the Worker bundle.
 */
import { toAnthropicTools, toOpenAITools, toGeminiTools, executeTool } from './tools';

/** Ceiling on how long one provider call may run. */
const PROVIDER_TIMEOUT_MS = 120_000;

/** Ceiling on tool round trips, so a looping model cannot run forever. */
const MAX_ITERATIONS = 5;

/** Events surfaced to the client. */
export type StreamEvent =
  | { type: 'token'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_start'; name: string }
  | { type: 'tool_exec'; name: string }
  | { type: 'tool_result'; name: string }
  | { type: 'done' }
  | { type: 'error'; message: string };

/** Internal, per-chunk parse output. */
type ParsedEvent =
  | { type: 'token'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'thinking_signature'; signature: string }
  | { type: 'tool_start'; id: string; name: string; index: number }
  | { type: 'tool_delta'; index: number; json: string }
  | { type: 'tool_stop'; index: number };

interface PendingTool {
  id: string;
  name: string;
  json: string;
}

/** A message in provider-neutral form. */
export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  content: unknown;
  tool_call_id?: string;
  tool_calls?: unknown[];
}

export interface StreamOptions {
  db: D1Database;
  provider: string;
  model: string;
  apiKey: string;
  messages: ChatMessage[];
  systemPrompt: string;
  useTools: boolean;
  thinking: boolean;
  userId: string;
  signal: AbortSignal;
  onEvent(event: StreamEvent): void;
}

/** Splits an SSE body into `data:` payloads. */
async function* sseLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('data: ')) yield line.slice(6).trim();
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Parses Anthropic's event stream. */
async function* parseAnthropic(body: ReadableStream<Uint8Array>): AsyncGenerator<ParsedEvent> {
  let index = 0;
  for await (const payload of sseLines(body)) {
    if (!payload || payload === '[DONE]') continue;
    let event: any;
    try {
      event = JSON.parse(payload);
    } catch {
      continue;
    }

    if (event.type === 'content_block_start') {
      index = event.index ?? 0;
      const block = event.content_block;
      if (block?.type === 'tool_use') {
        yield { type: 'tool_start', id: block.id, name: block.name, index };
      }
    } else if (event.type === 'content_block_delta') {
      const d = event.delta;
      if (d?.type === 'text_delta') yield { type: 'token', text: d.text };
      else if (d?.type === 'thinking_delta') yield { type: 'thinking', text: d.thinking };
      else if (d?.type === 'signature_delta')
        yield { type: 'thinking_signature', signature: d.signature };
      else if (d?.type === 'input_json_delta')
        yield { type: 'tool_delta', index: event.index ?? index, json: d.partial_json };
    } else if (event.type === 'content_block_stop') {
      yield { type: 'tool_stop', index: event.index ?? index };
    }
  }
}

/** Parses the OpenAI/xAI event stream. */
async function* parseOpenAI(body: ReadableStream<Uint8Array>): AsyncGenerator<ParsedEvent> {
  const started = new Set<number>();
  for await (const payload of sseLines(body)) {
    if (!payload || payload === '[DONE]') continue;
    let event: any;
    try {
      event = JSON.parse(payload);
    } catch {
      continue;
    }

    const delta = event.choices?.[0]?.delta;
    if (!delta) continue;

    if (typeof delta.content === 'string' && delta.content) {
      yield { type: 'token', text: delta.content };
    }

    // Parallel tool calls arrive interleaved and are distinguished ONLY by
    // tc.index. Keying on anything else concatenates two calls' arguments into
    // one unparseable string.
    for (const tc of delta.tool_calls ?? []) {
      const idx = tc.index ?? 0;
      if (!started.has(idx) && tc.function?.name) {
        started.add(idx);
        yield {
          type: 'tool_start',
          id: tc.id ?? `call_${idx}`,
          name: tc.function.name,
          index: idx,
        };
      }
      if (tc.function?.arguments) {
        yield { type: 'tool_delta', index: idx, json: tc.function.arguments };
      }
    }

    if (event.choices?.[0]?.finish_reason) {
      for (const idx of started) yield { type: 'tool_stop', index: idx };
    }
  }
}

/** Parses Gemini's streamGenerateContent output. */
async function* parseGemini(body: ReadableStream<Uint8Array>): AsyncGenerator<ParsedEvent> {
  let index = 0;
  for await (const payload of sseLines(body)) {
    if (!payload) continue;
    let event: any;
    try {
      event = JSON.parse(payload);
    } catch {
      continue;
    }

    for (const part of event.candidates?.[0]?.content?.parts ?? []) {
      if (part.thought && typeof part.text === 'string') {
        yield { type: 'thinking', text: part.text };
      } else if (typeof part.text === 'string' && part.text) {
        yield { type: 'token', text: part.text };
      } else if (part.functionCall) {
        const idx = index++;
        yield { type: 'tool_start', id: `call_${idx}`, name: part.functionCall.name, index: idx };
        yield {
          type: 'tool_delta',
          index: idx,
          json: JSON.stringify(part.functionCall.args ?? {}),
        };
        yield { type: 'tool_stop', index: idx };
      }
    }
  }
}

/** Raises a provider failure without leaking the provider's own response body. */
async function providerFailure(provider: string, res: Response): Promise<never> {
  // Logged server-side, never relayed: provider errors can echo the request,
  // and the request carries page content.
  const detail = await res.text().catch(() => '');
  console.error(`[ai] ${provider} error ${res.status}: ${detail.slice(0, 500)}`);
  throw new Error(`${provider}_error_${res.status}`);
}

/** Opens the provider stream for one iteration. */
async function openStream(
  o: StreamOptions,
  messages: ChatMessage[],
): Promise<AsyncGenerator<ParsedEvent>> {
  const { provider, model, apiKey, systemPrompt, useTools, thinking, signal } = o;

  if (provider === 'anthropic') {
    const body: Record<string, unknown> = {
      model,
      max_tokens: thinking ? 16000 : 4096,
      system: systemPrompt,
      messages,
      stream: true,
    };
    if (thinking) body.thinking = { type: 'enabled', budget_tokens: 8000 };
    if (useTools) body.tools = toAnthropicTools();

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
    if (!res.ok || !res.body) return providerFailure('anthropic', res);
    return parseAnthropic(res.body);
  }

  if (provider === 'openai' || provider === 'xai') {
    const baseUrl = provider === 'xai' ? 'https://api.x.ai/v1' : 'https://api.openai.com/v1';
    const oai: unknown[] = [{ role: 'system', content: systemPrompt }];
    for (const m of messages) {
      if (m.role === 'tool')
        oai.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content });
      else if (m.tool_calls?.length)
        oai.push({ role: 'assistant', content: m.content ?? null, tool_calls: m.tool_calls });
      else if (typeof m.content === 'string') oai.push({ role: m.role, content: m.content });
    }

    const body: Record<string, unknown> = { model, messages: oai, stream: true };
    if (useTools) body.tools = toOpenAITools();

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok || !res.body) return providerFailure(provider, res);
    return parseOpenAI(res.body);
  }

  if (provider === 'gemini') {
    const contents: unknown[] = [];
    for (const m of messages) {
      if (typeof m.content === 'string' && m.content.trim()) {
        contents.push({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        });
      } else if (Array.isArray(m.content)) {
        contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: m.content });
      }
    }

    const body: Record<string, unknown> = {
      contents,
      systemInstruction: { parts: [{ text: systemPrompt }] },
    };
    if (useTools) body.tools = toGeminiTools();
    if (thinking) body.generationConfig = { thinkingConfig: { includeThoughts: true } };

    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}` +
      ':streamGenerateContent?alt=sse';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok || !res.body) return providerFailure('gemini', res);
    return parseGemini(res.body);
  }

  throw new Error(`unsupported_provider_${provider}`);
}

/**
 * Runs the chat, executing tools and continuing until the model stops asking.
 *
 * @param o Stream options.
 * @return Nothing; results arrive through o.onEvent.
 */
export async function streamChat(o: StreamOptions): Promise<void> {
  const timeout = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
  const signal = AbortSignal.any([o.signal, timeout]);
  const run: StreamOptions = { ...o, signal };

  const messages = [...o.messages];

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    if (signal.aborted) return;

    const events = await openStream(run, messages);

    let fullText = '';
    const pending = new Map<number, PendingTool>();
    const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];

    for await (const event of events) {
      if (signal.aborted) return;
      switch (event.type) {
        case 'token':
          fullText += event.text;
          o.onEvent({ type: 'token', text: event.text });
          break;
        case 'thinking':
          o.onEvent({ type: 'thinking', text: event.text });
          break;
        case 'tool_start':
          pending.set(event.index, { id: event.id, name: event.name, json: '' });
          o.onEvent({ type: 'tool_start', name: event.name });
          break;
        case 'tool_delta': {
          const p = pending.get(event.index);
          if (p) p.json += event.json;
          break;
        }
        case 'tool_stop': {
          const p = pending.get(event.index);
          if (!p) break;
          pending.delete(event.index);
          let args: Record<string, unknown> = {};
          try {
            args = p.json ? (JSON.parse(p.json) as Record<string, unknown>) : {};
          } catch {
            args = {};
          }
          calls.push({ id: p.id, name: p.name, args });
          break;
        }
        default:
          break;
      }
    }

    if (signal.aborted) return;
    if (calls.length === 0 || !o.useTools) break;

    const results: Array<{ id: string; name: string; result: string }> = [];
    for (const call of calls) {
      // Arguments and results carry private note content and are never logged.
      o.onEvent({ type: 'tool_exec', name: call.name });
      const result = await executeTool(call.name);
      results.push({ id: call.id, name: call.name, result });
      o.onEvent({ type: 'tool_result', name: call.name });
    }

    if (o.provider === 'anthropic') {
      const content: unknown[] = [];
      if (fullText) content.push({ type: 'text', text: fullText });
      for (const call of calls)
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
      messages.push({ role: 'assistant', content });
      messages.push({
        role: 'user',
        content: results.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.id,
          content: r.result,
        })),
      });
    } else if (o.provider === 'gemini') {
      const parts: unknown[] = [];
      if (fullText) parts.push({ text: fullText });
      for (const call of calls) parts.push({ functionCall: { name: call.name, args: call.args } });
      messages.push({ role: 'assistant', content: parts });
      messages.push({
        role: 'user',
        content: results.map((r) => ({
          functionResponse: { name: r.name, response: { result: r.result } },
        })),
      });
    } else {
      messages.push({
        role: 'assistant',
        content: fullText || null,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      });
      for (const r of results)
        messages.push({ role: 'tool', tool_call_id: r.id, content: r.result });
    }
  }

  if (!signal.aborted) o.onEvent({ type: 'done' });
}
