/**
 * Serialization utilities for converting between formats.
 *
 * Handles parsing of JSON block data, markdown content,
 * and serialization back to JSON for storage.
 */
import type { Block, InlineContent } from './block-types';
import { createBlock } from './utils';

/**
 * Block id marking a document whose stored content could not be parsed.
 *
 * parseContent() returns a single block carrying this id when the stored
 * content is JSON-shaped but malformed. The block keeps the original raw
 * string verbatim as its text, and serializeBlocks() writes that raw string
 * straight back, so an unreadable document is never overwritten by a lossy
 * reinterpretation of itself.
 */
export const PARSE_ERROR_BLOCK_ID = '__quilt-parse-error__';

/**
 * Checks whether parseContent() returned a parse-error placeholder.
 *
 * Callers should surface a "this page could not be loaded" state instead of
 * treating the result as ordinary editable content.
 *
 * @param blocks - Blocks returned by parseContent
 * @returns True when the stored document failed to parse
 */
export function isParseError(blocks: Block[]): boolean {
  return blocks.length === 1 && blocks[0]?.id === PARSE_ERROR_BLOCK_ID;
}

/**
 * Builds the placeholder returned for unparseable JSON-shaped content.
 *
 * The raw string is preserved verbatim as the block's text so the original
 * bytes stay visible and recoverable from the UI.
 *
 * @param raw - The raw content string that failed to parse
 * @returns A single marked paragraph block
 */
function createParseErrorBlock(raw: string): Block {
  return {
    id: PARSE_ERROR_BLOCK_ID,
    type: 'paragraph',
    props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' },
    content: [{ type: 'text', text: raw, styles: {} }],
    children: [],
  };
}

/**
 * Parses raw content string into block structure.
 *
 * Supports multiple input formats:
 * - JSON array of blocks: Direct block structure
 * - JSON with markdown format: { format: 'markdown', content: '...' }
 * - Plain markdown: Parsed line by line into blocks
 *
 * The markdown parser is only used for input that is genuinely legacy
 * markdown (it does not start with '[' or '{'). JSON-shaped input that fails
 * to parse returns the parse-error placeholder instead of being silently
 * degraded into unstyled markdown text.
 *
 * Always returns at least one block.
 *
 * @param raw - Raw content string to parse
 * @returns Array of Block objects, or a single parse-error block
 */
/** First envelope byte: the AES-GCM version tag from lib/crypto/envelope.ts. */
const ENVELOPE_V1 = 1;

/** Shortest envelope: version byte, 96-bit nonce, 128-bit tag. */
const ENVELOPE_MIN_BYTES = 1 + 12 + 16;

/**
 * Whether a stored value is an encryption envelope the editor cannot render.
 *
 * Base64 of a v1 envelope always starts 'A', which is neither '[' nor '{', so
 * without this check it takes the legacy-markdown branch below.
 *
 * @param trimmed - Trimmed raw content
 * @returns True when the value decodes to a v1 envelope
 */
function looksLikeEnvelope(trimmed: string): boolean {
  // Cheap reject first: base64 only, and long enough to hold a sealed message.
  if (trimmed.length < 40 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return false;
  try {
    const head = atob(trimmed.slice(0, 4));
    // 3 bytes from 4 base64 chars; the version is the first of them.
    return head.charCodeAt(0) === ENVELOPE_V1 && (trimmed.length / 4) * 3 >= ENVELOPE_MIN_BYTES;
  } catch {
    return false;
  }
}

export function parseContent(raw: string): Block[] {
  if (!raw) return [createBlock('paragraph')];

  const trimmed = raw.trim();

  // Ciphertext must never reach the markdown branch: it would mount the editor
  // read-write and the first keystroke would save over the note.
  if (looksLikeEnvelope(trimmed)) return [createParseErrorBlock(raw)];

  const looksLikeJson = trimmed.startsWith('[') || trimmed.startsWith('{');

  let blocks: Block[];
  if (!looksLikeJson) {
    blocks = parseLegacyMarkdown(raw);
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Corrupt or truncated JSON. Reinterpreting it as markdown would drop the
      // real structure and destroy it on the next save, so fail loudly instead.
      return [createParseErrorBlock(raw)];
    }

    const wrapper = parsed as { format?: string; content?: string } | null;
    if (wrapper && wrapper.format === 'markdown') {
      blocks = parseLegacyMarkdown(wrapper.content || '');
    } else if (Array.isArray(parsed)) {
      try {
        blocks = normalizeBlocks(parsed, legacyBlockIds(raw));
      } catch {
        // Valid JSON, but the block array is malformed beyond normalization.
        return [createParseErrorBlock(raw)];
      }
    } else {
      blocks = [createBlock('paragraph')];
    }
  }

  if (blocks.length === 0) {
    blocks.push(createBlock('paragraph'));
  }

  return blocks;
}

// The same stored legacy document must have the same block IDs on every read.
// Scope the fallback IDs to its source so a replaced document cannot reuse them.
function legacyBlockIds(source: string) {
  let prefix: string | undefined;
  let index = 0;
  return () => {
    if (!prefix) {
      let hash = 2166136261;
      for (let offset = 0; offset < source.length; offset++)
        hash = Math.imul(hash ^ source.charCodeAt(offset), 16777619);
      prefix = `legacy-${source.length}-${(hash >>> 0).toString(36)}`;
    }
    return `${prefix}-${index++}`;
  };
}

function parseLegacyMarkdown(source: string) {
  const nextId = legacyBlockIds(source);
  return parseMarkdownToBlocks(source).map((block) => ({ ...block, id: nextId() }));
}

/**
 * Normalizes raw block data to ensure valid structure.
 *
 * Fills in missing IDs, maps block types, and applies default
 * property values. Recursively processes children blocks.
 *
 * A newline inside a text run is a SOFT BREAK — what the user typed with
 * Shift+Enter — and is preserved as-is. Loading used to split such a block
 * into one block per line, which was wrong three times over: it invented block
 * boundaries the user never asked for, it discarded the original block id, and
 * it took an early `continue` that skipped the children branch below, so every
 * descendant of the block was destroyed and the truncated tree was written
 * back on the next save.
 *
 * Nothing needs the split. `.quilt-editable` is `white-space: pre-wrap`, so a
 * newline in a text node already renders as a line break — codeBlock has
 * relied on exactly that all along. And the legacy markdown parser splits on
 * newlines itself, emitting one block per line, so it never hands a text run
 * containing one to this function.
 *
 * @param raw - Array of raw block-like objects
 * @returns Array of properly structured Block objects
 */
function normalizeBlocks(raw: any[], nextId: () => string): Block[] {
  const result: Block[] = [];

  for (const b of raw) {
    const blockType = mapBlockType(b.type);
    const baseProps = {
      textColor: b.props?.textColor || 'default',
      backgroundColor: b.props?.backgroundColor || 'default',
      textAlignment: b.props?.textAlignment || 'left',
      level: b.props?.level,
      checked: b.props?.checked,
      ...(b.props?.latex ? { latex: b.props.latex } : {}),
      ...(b.props?.url ? { url: b.props.url } : {}),
      ...(blockType === 'linkedDatabase' && typeof b.props?.linkedViewId === 'string'
        ? { linkedViewId: b.props.linkedViewId }
        : {}),
      ...(blockType === 'linkedDatabase' && b.props?.linkedDisplay === 'page'
        ? { linkedDisplay: 'page' as const }
        : {}),
      ...(b.props?.language ? { language: b.props.language } : {}),
    };

    result.push({
      id: b.id || nextId(),
      type: blockType,
      props: baseProps,
      content: normalizeContent(b.content),
      children: b.children ? normalizeBlocks(b.children, nextId) : [],
    });
  }

  return result;
}

/**
 * Maps a string type to a valid BlockType.
 *
 * Returns 'paragraph' for unknown types to ensure
 * graceful degradation with malformed data.
 *
 * @param type - String type name from raw data
 * @returns Valid BlockType value
 */
function mapBlockType(type: string): Block['type'] {
  const typeMap: Record<string, Block['type']> = {
    paragraph: 'paragraph',
    heading: 'heading',
    bulletListItem: 'bulletListItem',
    numberedListItem: 'numberedListItem',
    checkListItem: 'checkListItem',
    codeBlock: 'codeBlock',
    toggle: 'toggle',
    quote: 'quote',
    mathBlock: 'mathBlock',
    urlEmbed: 'urlEmbed',
    linkedDatabase: 'linkedDatabase',
  };
  return typeMap[type] || 'paragraph';
}

/**
 * Normalizes raw inline content to ensure valid structure.
 *
 * Filters to only valid content types (text, mention) and
 * applies default values for missing style properties.
 *
 * @param content - Raw content array from parsed data
 * @returns Array of properly structured InlineContent objects
 */
function normalizeContent(content: any): InlineContent[] {
  if (!content || !Array.isArray(content)) return [];
  return content
    .filter((c: any) => c.type === 'text' || c.type === 'mention')
    .map((c: any) => {
      if (c.type === 'mention') {
        return {
          type: 'mention' as const,
          mentionType: c.mentionType || 'user',
          id: c.id || '',
          name: c.name || '',
        };
      }
      return {
        type: 'text' as const,
        text: c.text || '',
        styles: {
          bold: c.styles?.bold || false,
          italic: c.styles?.italic || false,
          code: c.styles?.code || false,
          underline: c.styles?.underline || false,
          strikethrough: c.styles?.strikethrough || false,
          ...(c.styles?.textColor ? { textColor: c.styles.textColor } : {}),
          ...(c.styles?.backgroundColor ? { backgroundColor: c.styles.backgroundColor } : {}),
          ...(c.styles?.link ? { link: c.styles.link } : {}),
          ...(c.styles?.latex ? { latex: true } : {}),
        },
      };
    });
}

/**
 * Parses markdown text into block structure.
 *
 * Supports common markdown elements:
 * - Headings (# ## ###)
 * - Bullet lists (- or *)
 * - Numbered lists (1. 2. etc)
 * - Checkboxes (- [x] or - [ ])
 * - Blockquotes (>)
 * - Code blocks (```)
 *
 * Removes horizontal rules and handles unclosed code blocks.
 *
 * @param markdown - Markdown text to parse
 * @returns Array of Block objects
 */
function parseMarkdownToBlocks(markdown: string): Block[] {
  const processed = markdown.replace(/^(-{3,}|_{3,}|\*{3,})$/gm, '');
  const lines = processed.split('\n');
  const blocks: Block[] = [];

  let inCodeBlock = false;
  let codeLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith('```')) {
      if (inCodeBlock) {
        blocks.push(
          createBlock('codeBlock', {
            content: [{ type: 'text', text: codeLines.join('\n'), styles: {} }],
          }),
        );
        codeLines = [];
        inCodeBlock = false;
      } else {
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(line);
      continue;
    }

    if (line.startsWith('#### ')) {
      blocks.push(createBlock('heading', {
        props: { level: 4 },
        content: [{ type: 'text', text: line.slice(5), styles: {} }],
      }));
    } else if (line.startsWith('### ')) {
      blocks.push(
        createBlock('heading', {
          props: { level: 3 },
          content: [{ type: 'text', text: line.slice(4), styles: {} }],
        }),
      );
    } else if (line.startsWith('## ')) {
      blocks.push(
        createBlock('heading', {
          props: { level: 2 },
          content: [{ type: 'text', text: line.slice(3), styles: {} }],
        }),
      );
    } else if (line.startsWith('# ')) {
      blocks.push(
        createBlock('heading', {
          props: { level: 1 },
          content: [{ type: 'text', text: line.slice(2), styles: {} }],
        }),
      );
    } else if (line.startsWith('- [x] ') || line.startsWith('- [ ] ')) {
      blocks.push(
        createBlock('checkListItem', {
          props: { checked: line.startsWith('- [x] ') },
          content: [{ type: 'text', text: line.slice(6), styles: {} }],
        }),
      );
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      blocks.push(
        createBlock('bulletListItem', {
          content: [{ type: 'text', text: line.slice(2), styles: {} }],
        }),
      );
    } else if (/^\d+\.\s/.test(line)) {
      blocks.push(
        createBlock('numberedListItem', {
          content: [{ type: 'text', text: line.replace(/^\d+\.\s/, ''), styles: {} }],
        }),
      );
    } else if (line.startsWith('> ')) {
      blocks.push(
        createBlock('quote', {
          content: [{ type: 'text', text: line.slice(2), styles: {} }],
        }),
      );
    } else {
      blocks.push(
        createBlock('paragraph', {
          content: line ? [{ type: 'text', text: line, styles: {} }] : [],
        }),
      );
    }
  }

  // Handle unclosed code block
  if (inCodeBlock && codeLines.length > 0) {
    blocks.push(
      createBlock('codeBlock', {
        content: [{ type: 'text', text: codeLines.join('\n'), styles: {} }],
      }),
    );
  }

  return blocks;
}

/**
 * Serializes blocks to JSON string for storage.
 *
 * A parse-error placeholder is never written back as JSON: the preserved raw
 * string is returned instead, so a save triggered while an unreadable document
 * is open rewrites the original bytes rather than destroying them.
 *
 * @param blocks - Array of blocks to serialize
 * @returns JSON string representation of the blocks
 */
export function serializeBlocks(blocks: Block[]): string {
  const [first] = blocks;
  if (first && isParseError(blocks)) {
    return first.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
  }
  return JSON.stringify(blocks);
}
