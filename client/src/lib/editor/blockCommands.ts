import type { Block } from './block-types';
import { contentToText } from './inline-text';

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
