/**
 * AI tools — deliberately empty.
 *
 * This module used to expose search_pages, read_page, create_page and
 * update_blocks, all of which read or wrote note content on the server. None of
 * them can work now: page bodies and titles reach the Worker as ciphertext and
 * the key to open them exists only on the user's device. A tool that returned
 * base64 to the model would be worse than no tool, and one that could return
 * plaintext would mean the encryption claim was false.
 *
 * What the model can still see is what the CLIENT chooses to send it: the page
 * the user has open, decrypted in the browser, attached to the request with the
 * user's explicit consent. That path lives in routes/ai.ts.
 *
 * Restoring tool use means executing the tools in the browser, where the keys
 * are — the Worker relays the model's request to the client and the client
 * answers it. That is a real design, and it is not this one.
 */

/** One callable tool. Kept so the shape is documented for the client-side port. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * No server-executable tools exist.
 *
 * Exported as an empty list rather than deleted so the provider adapters keep
 * one code path, and so a future client-executed tool set has somewhere
 * obvious to be declared.
 */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [];

/** Anthropic tool shape. Empty while no tool can run server-side. */
export function toAnthropicTools(): unknown[] {
  return [];
}

/** OpenAI and xAI tool shape. Empty while no tool can run server-side. */
export function toOpenAITools(): unknown[] {
  return [];
}

/** Gemini tool shape. Empty while no tool can run server-side. */
export function toGeminiTools(): unknown[] {
  return [];
}

/**
 * Rejects any tool call.
 *
 * The model is never offered a tool, so reaching this means a provider invented
 * one. Answering with an error keeps the agent loop honest instead of letting a
 * fabricated call look like it did something.
 *
 * @param name Tool the model asked for.
 * @return An error payload for the model.
 */
export async function executeTool(name: string): Promise<string> {
  return JSON.stringify({
    error: `도구를 사용할 수 없습니다: ${name}. 노트는 암호화되어 있어 서버가 읽을 수 없습니다.`,
  });
}
