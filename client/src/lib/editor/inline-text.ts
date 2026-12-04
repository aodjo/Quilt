import type { InlineContent, MentionContent } from './block-types';

// ── Mention measurement ──

/**
 * The characters a mention occupies, in the model and on screen alike.
 *
 * Page mentions render as a bare chip with no leading '@'; user mentions keep
 * theirs. That is a deliberate UI decision, so the model has to agree with it.
 *
 * This is the ONE place that answer may be computed. It exists because the
 * answer used to be inlined in five places — `contentToText`, `splitContentAt`,
 * `InlineContent.tsx`, `renderContentToDOM` and `MentionMenu`'s private slicer —
 * and they disagreed: the model counted the '@' for page mentions, the renderers
 * did not. Since every offset is derived from the DOM, that second copy silently
 * shifted every conversion by one character per preceding page mention, which
 * corrupted Enter-splitting, Backspace-merging, cross-block delete, inline-code
 * ranges and mention insertion. Call this instead of re-deriving the string.
 *
 * @param item - Mention run to measure
 * @returns Exactly the text this mention contributes to the block
 */
export function mentionText(item: MentionContent): string {
  return item.mentionType === 'page' ? item.name : `@${item.name}`;
}

// ── Text extraction ──

/**
 * Extracts plain text from inline content array.
 *
 * Mentions contribute `mentionText(item)`, so the result is character-for-
 * character what the renderers put in the DOM.
 * All content is concatenated without separators.
 *
 * @param content - Array of inline content items
 * @returns Plain text representation of the content
 */
export function contentToText(content: InlineContent[]): string {
  return content.map((c) => (c.type === 'mention' ? mentionText(c) : c.text)).join('');
}
