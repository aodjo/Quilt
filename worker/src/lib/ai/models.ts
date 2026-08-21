/**
 * Model registry and prompt resolution.
 *
 * Both exist to keep client input away from things it must not steer: which
 * model the admin's API key pays for, and which file becomes the system prompt.
 */
import { PROMPTS } from '../../prompts';

/** One selectable model. */
export interface ModelEntry {
  id: string;
  name: string;
  supportsThinking: boolean;
}

/** Providers and the models this application will call. */
export const MODEL_REGISTRY: Record<string, { name: string; models: ModelEntry[] }> = {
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
 * The provider a model belongs to.
 *
 * The route rejects any model this cannot place, so an unlisted or more
 * expensive model can never be billed to the configured key.
 *
 * @param modelId Model identifier from the client.
 * @return Provider key, or null when unknown.
 */
export function getProviderForModel(modelId: string): string | null {
  for (const [provider, group] of Object.entries(MODEL_REGISTRY)) {
    if (group.models.some((m) => m.id === modelId)) return provider;
  }
  return null;
}

/**
 * Maps a client promptType to a bundled prompt name.
 *
 * An ALLOWLIST, not string surgery. The Express version originally sliced the
 * promptType into a filesystem path, which let a crafted value reach files
 * outside the prompt directory. Nothing here is derived from client input
 * beyond a table lookup.
 */
const PROMPT_ALLOWLIST: Record<string, string> = {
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
  // The toolbar client turns the first hyphen of an action id into a slash, so
  // these spellings arrive for the translate and action-items actions.
  'toolbar-translate/en': 'toolbar/translate',
  'toolbar-translate/ko': 'toolbar/translate',
  'toolbar-translate/ja': 'toolbar/translate',
  'toolbar-action/items': 'inline/action-items',
  'toolbar-action-items': 'inline/action-items',
};

/**
 * Resolves a client promptType to a prompt name.
 *
 * @param promptType Value sent by the client.
 * @return Prompt name, or null when unrecognised.
 */
export function resolvePromptName(promptType: unknown): string | null {
  if (promptType === undefined || promptType === null || promptType === '') return 'chat';
  if (typeof promptType !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(PROMPT_ALLOWLIST, promptType)
    ? (PROMPT_ALLOWLIST[promptType] ?? null)
    : null;
}

/**
 * Reads a bundled prompt.
 *
 * @param name Prompt name from resolvePromptName.
 * @return The prompt text, or '' when missing.
 */
export function getPrompt(name: string): string {
  const text = PROMPTS[name];
  if (text === undefined) {
    console.warn(`[ai] prompt not found: ${name}`);
    return '';
  }
  return text;
}

/** Models the caller may pick, limited to providers that have a key. */
export function getAvailableModels(configured: ReadonlySet<string>) {
  return Object.entries(MODEL_REGISTRY)
    .filter(([provider]) => configured.has(provider))
    .map(([provider, group]) => ({ provider, name: group.name, models: group.models }));
}
