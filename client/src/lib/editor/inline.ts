/**
 * inline - Pure, framework-free model for the editor's inline content.
 *
 * This module holds the JSX-free half of what used to live in
 * `InlineContent.tsx`: the functions that measure, split and merge
 * `InlineContent[]` arrays. Keeping them in a plain `.ts` file means they can
 * be imported (and unit tested) without a JSX-capable runtime.
 *
 * `InlineContent.tsx` now contains only the React view layer and imports the
 * model from here. There is exactly one path to these functions — no
 * re-exports live in the view file.
 *
 * Every offset the editor works with originates in the DOM, as
 * `Range.toString().length`. The model is therefore only correct while it
 * measures each run exactly as the renderers paint it — see `mentionText`.
 */
import type {
  InlineContent as InlineContentType,
  MentionContent,
  TextStyle,
} from './types';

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
export function contentToText(content: InlineContentType[]): string {
  return content.map(c => c.type === 'mention' ? mentionText(c) : c.text).join('');
}

// ── Splitting ──

/**
 * Splits content array at a character offset, preserving styles.
 *
 * The offset is measured in rendered characters, which is what callers get from
 * the DOM, so mentions are measured with `mentionText`.
 *
 * @param content - Array of inline content
 * @param offset - Character offset to split at
 * @returns Tuple of [before, after] content arrays
 */
export function splitContentAt(
  content: InlineContentType[],
  offset: number
): [InlineContentType[], InlineContentType[]] {
  const before: InlineContentType[] = [];
  const after: InlineContentType[] = [];
  let pos = 0;

  for (const item of content) {
    const itemLen = item.type === 'mention' ? mentionText(item).length : item.text.length;
    const itemEnd = pos + itemLen;

    if (itemEnd <= offset) {
      // Entire item is before the split point
      before.push(item);
    } else if (pos >= offset) {
      // Entire item is after the split point
      after.push(item);
    } else {
      // Item spans the split point - need to split it
      if (item.type === 'mention') {
        // Mentions can't be split, put in before
        before.push(item);
      } else {
        const splitPos = offset - pos;
        const beforeText = item.text.slice(0, splitPos);
        const afterText = item.text.slice(splitPos);
        if (beforeText) {
          before.push({ ...item, text: beforeText });
        }
        if (afterText) {
          after.push({ ...item, text: afterText });
        }
      }
    }
    pos = itemEnd;
  }

  return [before, after];
}

// ── Style comparison ──

/**
 * Reduces a single style value to its canonical form for comparison.
 *
 * Absent, null, `false` and empty string all mean "this style is not applied",
 * so they collapse to the same value.
 *
 * @param value - Raw style value
 * @returns Canonical value used for equality checks
 */
function canonicalStyleValue(value: unknown): unknown {
  if (value === undefined || value === null || value === false || value === '') return undefined;
  return value;
}

/**
 * Canonical style equality check for inline text runs.
 *
 * This is the single source of truth for "do these two runs carry the same
 * formatting". It ignores key order and treats an absent flag and an explicit
 * `false` flag as identical, so runs loaded from disk (which store explicit
 * `false` values) merge with runs created while typing (which omit them)
 * instead of fragmenting the content array on every session.
 *
 * @param a - First style object
 * @param b - Second style object
 * @returns True when both runs carry the same formatting
 */
export function isSameStyles(a: TextStyle | undefined, b: TextStyle | undefined): boolean {
  const left = (a || {}) as Record<string, unknown>;
  const right = (b || {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (canonicalStyleValue(left[key]) !== canonicalStyleValue(right[key])) return false;
  }
  return true;
}

// ── Merging ──

/**
 * Merges two content arrays, preserving styles.
 * Combines adjacent text items with same styles.
 *
 * @param first - First content array
 * @param second - Second content array
 * @returns Merged content array
 */
export function mergeContent(
  first: InlineContentType[],
  second: InlineContentType[]
): InlineContentType[] {
  if (first.length === 0) return second;
  if (second.length === 0) return first;

  const result = [...first];
  const lastItem = result[result.length - 1];
  const firstSecondItem = second[0];

  // Try to merge last item of first with first item of second if same type and styles
  if (
    lastItem.type === 'text' &&
    firstSecondItem.type === 'text' &&
    isSameStyles(lastItem.styles, firstSecondItem.styles)
  ) {
    result[result.length - 1] = {
      ...lastItem,
      text: lastItem.text + firstSecondItem.text,
    };
    result.push(...second.slice(1));
  } else {
    result.push(...second);
  }

  return result;
}
