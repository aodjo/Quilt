/**
 * helpers - Shared fixture builders for the editor model test suite.
 *
 * Two shapes of inline content matter to these tests and they are NOT the same:
 *
 *  - "disk shape" (`txt`): what `normalizeContent` in serialization.ts writes.
 *    Every boolean style is present with an explicit value, optional styles are
 *    omitted entirely. Keys are emitted in the exact order normalizeContent uses
 *    so that `JSON.stringify` output can be string-compared.
 *  - "typing shape" (`typed`): what the editor builds while the user types —
 *    a sparse `styles` object with absent flags.
 *
 * `isSameStyles` treats the two as equal; the round-trip tests rely on the disk
 * shape being a fixed point of parse/serialize.
 */
import type {
  Block,
  BlockProps,
  BlockType,
  InlineContent,
  MentionContent,
  TextContent,
  TextStyle,
} from '../src/lib/editor/types.ts';
import { serializeBlocks, parseContent } from '../src/lib/editor/serialization.ts';

// ── Inline content builders ──

/**
 * Builds a text run in canonical "disk shape".
 *
 * Mirrors normalizeContent's output exactly, including key order, so blocks
 * built from this helper survive `serializeBlocks -> parseContent ->
 * serializeBlocks` as a byte-identical string.
 *
 * @param text - Run text
 * @param styles - Styles to apply; missing booleans become explicit `false`
 * @returns A canonical TextContent run
 */
export function txt(text: string, styles: TextStyle = {}): TextContent {
  return {
    type: 'text',
    text,
    styles: {
      bold: styles.bold || false,
      italic: styles.italic || false,
      code: styles.code || false,
      underline: styles.underline || false,
      strikethrough: styles.strikethrough || false,
      ...(styles.textColor ? { textColor: styles.textColor } : {}),
      ...(styles.backgroundColor ? { backgroundColor: styles.backgroundColor } : {}),
      ...(styles.link ? { link: styles.link } : {}),
      ...(styles.latex ? { latex: true } : {}),
    },
  };
}

/**
 * Builds a text run in "typing shape" - styles passed through verbatim.
 *
 * Used to prove that a run created in-session merges with a run loaded from
 * disk instead of fragmenting the content array.
 *
 * @param text - Run text
 * @param styles - Styles object stored as-is, with no defaults filled in
 * @returns A sparse TextContent run
 */
export function typed(text: string, styles: TextStyle = {}): TextContent {
  return { type: 'text', text, styles };
}

/**
 * Builds a page mention run.
 *
 * @param id - Target page id
 * @param name - Display name
 * @returns A MentionContent of type 'page'
 */
export function pageMention(id: string, name: string): MentionContent {
  return { type: 'mention', mentionType: 'page', id, name };
}

/**
 * Builds a user mention run.
 *
 * @param id - Target user id
 * @param name - Display name
 * @returns A MentionContent of type 'user'
 */
export function userMention(id: string, name: string): MentionContent {
  return { type: 'mention', mentionType: 'user', id, name };
}

// ── Block builders ──

/**
 * Builds a block in canonical "disk shape".
 *
 * Prop key order matches normalizeBlocks so serialized output is comparable as
 * a string. Optional props are omitted when not supplied, exactly as
 * `JSON.stringify` would drop the `undefined` normalizeBlocks assigns.
 *
 * @param id - Stable block id (never generated, so tests stay deterministic)
 * @param type - Block type
 * @param opts - Optional props, content and children
 * @returns A canonical Block
 */
export function blk(
  id: string,
  type: BlockType,
  opts: { props?: BlockProps; content?: InlineContent[]; children?: Block[] } = {},
): Block {
  const p = opts.props ?? {};
  return {
    id,
    type,
    props: {
      textColor: p.textColor || 'default',
      backgroundColor: p.backgroundColor || 'default',
      textAlignment: p.textAlignment || 'left',
      ...(p.level !== undefined ? { level: p.level } : {}),
      ...(p.checked !== undefined ? { checked: p.checked } : {}),
      ...(p.latex ? { latex: p.latex } : {}),
      ...(p.url ? { url: p.url } : {}),
      ...(p.language ? { language: p.language } : {}),
    },
    content: opts.content ?? [],
    children: opts.children ?? [],
  };
}

// ── Renderer mirror ──

/**
 * Reproduces the text a user actually sees for an inline content array.
 *
 * This is a deliberate duplicate of the two renderers, which cannot be imported
 * here because they live in `.tsx` files that Node's type stripping refuses:
 *   - InlineContent.tsx:56  `{item.mentionType === 'page' ? '' : '@'}{item.name}`
 *   - EditableContent.tsx:330 (renderContentToDOM) same expression
 *
 * If either renderer changes, these tests go stale rather than wrong - the
 * mention-offset tests compare this against `contentToText` and will fail loudly
 * the moment the model and the view are brought back into agreement.
 *
 * @param content - Inline content array
 * @returns The concatenated visible text as rendered to the DOM
 */
export function renderedText(content: InlineContent[]): string {
  return content
    .map((c) => (c.type === 'mention' ? `${c.mentionType === 'page' ? '' : '@'}${c.name}` : c.text))
    .join('');
}

// ── Round-trip helper ──

/**
 * Runs one storage round trip over a block array.
 *
 * @param blocks - Blocks to persist and reload
 * @returns The serialized string after a save/load/save cycle
 */
export function roundTrip(blocks: Block[]): string {
  return serializeBlocks(parseContent(serializeBlocks(blocks)));
}

/**
 * Replaces every block id with a positional placeholder.
 *
 * Some code paths (newline splitting, markdown parsing) mint fresh ids, so
 * structural comparisons have to ignore them to stay deterministic.
 *
 * @param blocks - Blocks to strip
 * @returns A deep copy with ids replaced by `#0`, `#1`, ...
 */
export function stripIds(blocks: Block[]): Block[] {
  let n = 0;
  const walk = (list: Block[]): Block[] =>
    list.map((b) => ({ ...b, id: `#${n++}`, children: walk(b.children) }));
  return walk(JSON.parse(JSON.stringify(blocks)) as Block[]);
}
