import type { Block, InlineContent } from './types';
import { createBlock } from './utils';

export function parseContent(raw: string, childPageIds?: string[]): Block[] {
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

  // Append child page blocks not already present
  if (childPageIds?.length) {
    const existing = new Set(
      blocks.filter(b => b.type === 'childPage').map(b => b.props.pageId)
    );
    for (const id of childPageIds) {
      if (!existing.has(id)) {
        blocks.push(createBlock('childPage', { props: { pageId: id } }));
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push(createBlock('paragraph'));
  }

  return blocks;
}

function normalizeBlocks(raw: any[]): Block[] {
  return raw.map(b => ({
    id: b.id || crypto.randomUUID?.() || String(Math.random()),
    type: mapBlockType(b.type),
    props: {
      textColor: b.props?.textColor || 'default',
      backgroundColor: b.props?.backgroundColor || 'default',
      textAlignment: b.props?.textAlignment || 'left',
      level: b.props?.level,
      checked: b.props?.checked,
      pageId: b.props?.pageId,
      ...(b.props?.latex ? { latex: b.props.latex } : {}),
      ...(b.props?.url ? { url: b.props.url } : {}),
    },
    content: normalizeContent(b.content),
    children: b.children ? normalizeBlocks(b.children) : [],
  }));
}

function mapBlockType(type: string): Block['type'] {
  const typeMap: Record<string, Block['type']> = {
    paragraph: 'paragraph',
    heading: 'heading',
    bulletListItem: 'bulletListItem',
    numberedListItem: 'numberedListItem',
    checkListItem: 'checkListItem',
    codeBlock: 'codeBlock',
    quote: 'quote',
    childPage: 'childPage',
    mathBlock: 'mathBlock',
    urlEmbed: 'urlEmbed',
  };
  return typeMap[type] || 'paragraph';
}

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

export function serializeBlocks(blocks: Block[]): string {
  return JSON.stringify(blocks);
}
