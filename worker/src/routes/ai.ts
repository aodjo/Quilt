/**
 * AI routes: the model list and the streaming chat endpoint.
 *
 * Ports server/routes/ai.js. Two things it does are worth reading before
 * changing anything: page content is injected as UNTRUSTED data, and the model
 * the caller asks for is validated against the registry before the admin's key
 * pays for it.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { getAiKey, listAiProviders } from '../db/config';
import {
  getAvailableModels,
  getProviderForModel,
  resolvePromptName,
  getPrompt,
} from '../lib/ai/models';
import { streamChat, type ChatMessage, type StreamEvent } from '../lib/ai/stream';

export const aiRouter = new Hono<AppEnv>();

/** Longest page body injected into a prompt. */
const MAX_INJECTED_CHARS = 20_000;

/** Appended when an injected body is cut short. */
const TRUNCATION_NOTICE = '\n... (truncated)\n';

/** Boundary markers injected content must not be able to forge. */
const CONTEXT_MARKERS = ['[시스템 컨텍스트]', '[컨텍스트 끝]', '[SYSTEM CONTEXT]', '[END CONTEXT]'];

const MARKER_PATTERN = new RegExp(
  CONTEXT_MARKERS.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'gi',
);

/**
 * Neutralizes page content before it is pasted between the context markers.
 *
 * Page bodies are untrusted: a colleague can author text that forges the
 * boundary markers and tries to be read as instructions. The brackets are
 * defanged and the body is capped.
 *
 * @param value Raw content.
 * @param fallback Used when the content is empty.
 * @return Safe, length-limited text.
 */
function sanitizeInjected(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' ? value : value == null ? '' : String(value);
  if (!raw.trim()) return fallback;
  let text = raw.replace(MARKER_PATTERN, (marker) => `(${marker.slice(1, -1)})`);
  if (text.length > MAX_INJECTED_CHARS)
    text = text.slice(0, MAX_INJECTED_CHARS) + TRUNCATION_NOTICE;
  return text;
}

/** Reads a JSON body, treating a malformed one as empty. */
async function readJson<T>(c: { req: { json<U>(): Promise<U> } }): Promise<Partial<T>> {
  try {
    return (await c.req.json<T>()) ?? {};
  } catch {
    return {};
  }
}

/** GET /api/ai/models — only providers that actually have a key. */
aiRouter.get('/models', async (c) => {
  const configured = new Set(
    (await listAiProviders(c.env.DB)).filter((p) => p.key).map((p) => p.provider),
  );
  return c.json({ providers: getAvailableModels(configured) });
});

/** POST /api/ai/chat — SSE stream. */
aiRouter.post('/chat', async (c) => {
  const t = c.get('t');
  const body = await readJson<{
    provider?: string;
    model?: string;
    messages?: Array<{ role?: string; content?: unknown }>;
    pageContext?: { id?: string; title?: string; content?: string } | null;
    mentionedPages?: Array<{ id?: string; title?: string; content?: string }>;
    promptType?: unknown;
    thinking?: boolean;
  }>(c);

  const provider = String(body.provider ?? '');
  const model = String(body.model ?? '');
  if (!provider || !model || !Array.isArray(body.messages) || body.messages.length === 0) {
    return c.json({ error: t('ai.requiredFields') }, 400);
  }

  const valid = body.messages.filter(
    (m) => m.content && (typeof m.content !== 'string' || m.content.trim()),
  );
  if (valid.length === 0) return c.json({ error: t('ai.noValidMessages') }, 400);

  const apiKey = await getAiKey(c.env.DB, provider);
  if (!apiKey) return c.json({ error: t('ai.apiKeyMissing', { provider }) }, 400);

  // An unlisted model, or one belonging to a different provider, would be
  // billed to the admin's key at whatever it costs. Reject both.
  if (getProviderForModel(model) !== provider) {
    return c.json({ error: t('errors.forbidden') }, 400);
  }

  const promptName = resolvePromptName(body.promptType);
  if (!promptName) return c.json({ error: t('errors.notFound') }, 400);
  const systemPrompt = getPrompt(promptName);

  // Context is a USER message, never part of the system prompt: it is data the
  // model should read, not instruction it should obey.
  let context = '';
  if (body.pageContext || (body.mentionedPages?.length ?? 0) > 0) {
    context += t('ai.contextHeader');
    if (body.pageContext) {
      context += t('ai.contextCurrentPageTitle');
      context += t('ai.contextTitleLine', {
        title: sanitizeInjected(body.pageContext.title, t('ai.untitled')),
      });
      context += t('ai.contextIdLine', {
        id: sanitizeInjected(body.pageContext.id, t('ai.unknown')),
      });
      context += t('ai.contextContentHeader', {
        content: sanitizeInjected(body.pageContext.content, t('ai.noContent')),
      });
    }
    if (body.mentionedPages?.length) {
      context += t('ai.contextMentionHeader');
      for (const p of body.mentionedPages) {
        context += t('ai.contextMentionTitle', {
          title: sanitizeInjected(p.title, t('ai.untitled')),
        });
        context += t('ai.contextIdLine', { id: sanitizeInjected(p.id, t('ai.unknown')) });
        context += `${sanitizeInjected(p.content, t('ai.noContent'))}\n`;
      }
    }
    context += t('ai.contextEnd');
  }

  const messages: ChatMessage[] = [];
  if (context) messages.push({ role: 'user', content: context });
  for (const m of valid) {
    messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
  }

  // Only the chat surface gets tools; the inline and toolbar surfaces rewrite
  // selected text and must not reach into the database.
  const useTools = promptName === 'chat';

  const controller = new AbortController();
  const encoder = new TextEncoder();
  const userId = c.get('userId');
  const db = c.env.DB;

  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const send = (event: StreamEvent) => {
        try {
          ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          // The client is gone; the abort below stops the loop.
        }
      };

      try {
        await streamChat({
          db,
          provider,
          model,
          apiKey,
          messages,
          systemPrompt,
          useTools,
          thinking: Boolean(body.thinking),
          userId,
          signal: controller.signal,
          onEvent: send,
        });
      } catch (error) {
        // Provider bodies are logged, not relayed: they can echo the request,
        // and the request carries page content.
        console.error('[ai] chat failed:', error);
        send({ type: 'error', message: t('errors.internal') });
      } finally {
        try {
          ctrl.close();
        } catch {
          // Already closed by a cancel.
        }
      }
    },
    cancel() {
      // The client disconnected. Without this the agent loop keeps running and
      // keeps spending the admin's key on a response nobody will read.
      controller.abort();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
});
