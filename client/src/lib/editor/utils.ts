import type { Block, BlockType, BlockProps, InlineContent } from './types';

let counter = 0;

export function generateId(): string {
  return `${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function createBlock(
  type: BlockType = 'paragraph',
  opts?: { props?: Partial<BlockProps>; content?: InlineContent[]; children?: Block[] }
): Block {
  return {
    id: generateId(),
    type,
    props: {
      textColor: 'default',
      backgroundColor: 'default',
      textAlignment: 'left',
      ...opts?.props,
    },
    content: opts?.content ?? [],
    children: opts?.children ?? [],
  };
}

export function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

export function flattenBlocks(blocks: Block[]): Block[] {
  const result: Block[] = [];
  for (const block of blocks) {
    result.push(block);
    if (block.children.length > 0) {
      result.push(...flattenBlocks(block.children));
    }
  }
  return result;
}

export function findBlockIndex(blocks: Block[], id: string): number {
  return blocks.findIndex(b => b.id === id);
}

export function isContentEmpty(content: InlineContent[]): boolean {
  return content.length === 0 || content.every(c => c.type === 'mention' || c.text === '');
}
