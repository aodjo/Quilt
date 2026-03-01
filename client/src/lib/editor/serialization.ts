/**
 * Serialization utilities for converting between formats.
 *
 * Handles parsing of JSON block data, markdown content,
 * and serialization back to JSON for storage.
 */
import type { Block, InlineContent } from './types';
import { createBlock } from './utils';

/**
 * Parses raw content string into block structure.
 *
 * Supports multiple input formats:
 * - JSON array of blocks: Direct block structure
 * - JSON with markdown format: { format: 'markdown', content: '...' }
 * - Plain markdown: Parsed line by line into blocks
 *
 * Always returns at least one empty paragraph block.
 *
 * @param raw - Raw content string to parse
 * @returns Array of Block objects
 */
export function parseContent(raw: string): Block[] {
  if (!raw) return [createBlock('paragraph')];

  let blocks: Block[];
  try {
    const parsed = JSON.parse(raw);
    if (parsed.format === 'markdown') {
      blocks = parseMarkdownToBlocks(parsed.content || '');
    } else if (Array.isArray(parsed)) {
      blocks = normalizeBlocks(parsed);
    } else {
      blocks = [createBlock('paragraph')];
    }
  } catch {
    blocks = parseMarkdownToBlocks(raw);
  }

  if (blocks.length === 0) {
    blocks.push(createBlock('paragraph'));
  }

  return blocks;
}

/**
 * Normalizes raw block data to ensure valid structure.
 *
 * Fills in missing IDs, maps block types, and applies default
 * property values. Recursively processes children blocks.
 * Splits blocks containing newlines in text content into multiple blocks.
 *
 * @param raw - Array of raw block-like objects
 * @returns Array of properly structured Block objects
 */
function normalizeBlocks(raw: any[]): Block[] {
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
      ...(b.props?.language ? { language: b.props.language } : {}),
    };

    // Check if content has newlines that need splitting (skip codeBlock)
    if (blockType !== 'codeBlock' && Array.isArray(b.content)) {
      const splitBlocks = splitBlockByNewlines(b.content, blockType, baseProps);
      if (splitBlocks.length > 1) {
        result.push(...splitBlocks);
        continue;
      }
    }

    result.push({
      id: b.id || crypto.randomUUID?.() || String(Math.random()),
      type: blockType,
      props: baseProps,
      content: normalizeContent(b.content),
      children: b.children ? normalizeBlocks(b.children) : [],
    });
  }

  return result;
}

/**
 * Splits a block's content by newlines into multiple blocks.
 *
 * @param content - Raw content array
 * @param blockType - The block type to use for split blocks
 * @param baseProps - Base props to apply to each block
 * @returns Array of blocks, or empty if no splitting needed
 */
function splitBlockByNewlines(content: any[], blockType: Block['type'], baseProps: any): Block[] {
  // Combine all text content to check for newlines
  let fullText = '';
  for (const c of content) {
    if (c.type === 'text' && c.text) {
      fullText += c.text;
    }
  }

  // If no newlines, return empty to signal no splitting needed
  if (!fullText.includes('\n')) return [];

  // Split by newlines and create separate blocks
  const lines = fullText.split('\n');
  const blocks: Block[] = [];

  for (const line of lines) {
    blocks.push({
      id: crypto.randomUUID?.() || String(Math.random()),
      type: blockType,
      props: { ...baseProps },
      content: line ? [{ type: 'text', text: line, styles: {} }] : [],
      children: [],
    });
  }

  return blocks;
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
    quote: 'quote',
    mathBlock: 'mathBlock',
    urlEmbed: 'urlEmbed',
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
        blocks.push(createBlock('codeBlock', {
          content: [{ type: 'text', text: codeLines.join('\n'), styles: {} }],
        }));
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

    if (line.startsWith('### ')) {
      blocks.push(createBlock('heading', {
        props: { level: 3 },
        content: [{ type: 'text', text: line.slice(4), styles: {} }],
      }));
    } else if (line.startsWith('## ')) {
      blocks.push(createBlock('heading', {
        props: { level: 2 },
        content: [{ type: 'text', text: line.slice(3), styles: {} }],
      }));
    } else if (line.startsWith('# ')) {
      blocks.push(createBlock('heading', {
        props: { level: 1 },
        content: [{ type: 'text', text: line.slice(2), styles: {} }],
      }));
    } else if (line.startsWith('- [x] ') || line.startsWith('- [ ] ')) {
      blocks.push(createBlock('checkListItem', {
        props: { checked: line.startsWith('- [x] ') },
        content: [{ type: 'text', text: line.slice(6), styles: {} }],
      }));
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      blocks.push(createBlock('bulletListItem', {
        content: [{ type: 'text', text: line.slice(2), styles: {} }],
      }));
    } else if (/^\d+\.\s/.test(line)) {
      blocks.push(createBlock('numberedListItem', {
        content: [{ type: 'text', text: line.replace(/^\d+\.\s/, ''), styles: {} }],
      }));
    } else if (line.startsWith('> ')) {
      blocks.push(createBlock('quote', {
        content: [{ type: 'text', text: line.slice(2), styles: {} }],
      }));
    } else {
      blocks.push(createBlock('paragraph', {
        content: line ? [{ type: 'text', text: line, styles: {} }] : [],
      }));
    }
  }

  // Handle unclosed code block
  if (inCodeBlock && codeLines.length > 0) {
    blocks.push(createBlock('codeBlock', {
      content: [{ type: 'text', text: codeLines.join('\n'), styles: {} }],
    }));
  }

  return blocks;
}

/**
 * Serializes blocks to JSON string for storage.
 *
 * @param blocks - Array of blocks to serialize
 * @returns JSON string representation of the blocks
 */
export function serializeBlocks(blocks: Block[]): string {
  return JSON.stringify(blocks);
}
