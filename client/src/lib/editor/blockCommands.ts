import type { Block, InlineContent } from './block-types';
import { contentToText, mergeContent, splitContentAt } from './inline';

export type Conversion = { type: Block['type']; props?: Block['props'] };
export const blockKeys: Record<string, Conversion> = {
  Digit0: { type: 'paragraph' },
  Digit1: { type: 'heading', props: { level: 1 } },
  Digit2: { type: 'heading', props: { level: 2 } },
  Digit3: { type: 'heading', props: { level: 3 } },
  Digit4: { type: 'checkListItem', props: { checked: false } },
  Digit5: { type: 'bulletListItem' },
  Digit6: { type: 'numberedListItem' },
  Digit7: { type: 'toggle' },
  Digit8: { type: 'codeBlock' },
};

export function convertBlock(block: Block, conversion: Conversion): Block {
  if (['linkedDatabase', 'mathBlock', 'urlEmbed'].includes(block.type)) return block;
  const { type } = conversion;
  const props = { ...block.props, ...conversion.props };
  if (type !== 'heading') delete props.level;
  if (type !== 'checkListItem') delete props.checked;
  if (type !== 'codeBlock') delete props.language;
  if (type === 'codeBlock') {
    const text = contentToText(block.content);
    return { ...block, type, props, content: text ? [{ type: 'text', text, styles: {} }] : [] };
  }
  return { ...block, type, props };
}

export type InlineStyle = 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code';

export function styleShortcut(code: string, shift: boolean): InlineStyle | undefined {
  if (shift) return code === 'KeyS' ? 'strikethrough' : undefined;
  switch (code) {
    case 'KeyB': return 'bold';
    case 'KeyI': return 'italic';
    case 'KeyU': return 'underline';
    case 'KeyE': return 'code';
  }
}

// Collect ranges first so a mixed selection receives one consistent change.
// Text selection omits folded descendants, block selection includes them.
export type RangeStyle = InlineStyle | { link: string } | { textColor: string } | { backgroundColor: string };

export function toggleRangeStyle(
  roots: Block[], ids: string[], style: RangeStyle, start = 0, end?: number,
): Block[] {
  const selected = new Set(ids);
  const parts = new Map<string, [InlineContent[], InlineContent[], InlineContent[]]>();
  let remove = true;
  const eligible = (run: InlineContent) => run.type === 'text' && !run.styles.latex && !!run.text;
  function collect(blocks: Block[]) {
    for (const block of blocks) {
      if (block.children.length) collect(block.children);
      if (!selected.has(block.id) || ['codeBlock', 'mathBlock', 'linkedDatabase', 'urlEmbed'].includes(block.type)) continue;
      const from = block.id === ids[0] ? start : 0;
      const to = block.id === ids[ids.length - 1] && end !== undefined ? end : contentToText(block.content).length;
      if (to <= from) continue;
      const [prefix, rest] = splitContentAt(block.content, from);
      const [middle, suffix] = splitContentAt(rest, to - from);
      if (!middle.some(eligible)) continue;
      if (typeof style === 'string' && middle.some(run => run.type === 'text' && eligible(run) && !run.styles[style])) remove = false;
      parts.set(block.id, [prefix, middle, suffix]);
    }
  }
  collect(roots);
  function apply(blocks: Block[]): Block[] {
    let result = blocks;
    blocks.forEach((block, index) => {
      const children = block.children.length ? apply(block.children) : block.children;
      const range = parts.get(block.id);
      if (!range && children === block.children) return;
      let content = block.content;
      if (range) {
        const [prefix, middle, suffix] = range;
        const styled = middle.map(run => run.type === 'text' && eligible(run)
          ? { ...run, styles: { ...run.styles, ...(typeof style === 'string' ? { [style]: !remove } : style) } } : run);
        content = mergeContent(mergeContent(prefix, styled), suffix);
      }
      if (result === blocks) result = blocks.slice();
      result[index] = { ...block, content, children };
    });
    return result;
  }
  return parts.size ? apply(roots) : roots;
}
