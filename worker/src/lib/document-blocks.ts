import type { Block } from '../../../client/src/lib/editor/block-types';
import { isLinkedViewId, isUnconfiguredDatabaseBlock } from './database-linked';

export const DOCUMENT_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'codeBlock',
  'toggle',
  'quote',
  'mathBlock',
  'urlEmbed',
  'linkedDatabase',
]);

export function isSafeDocumentLink(value: unknown): value is string {
  return typeof value === 'string' &&
    /^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(value) &&
    !/[\u0000-\u001f\u007f\\]/.test(value);
}

export function isDocumentBlockId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function isLinkedDatabaseBlock(block: Block): boolean {
  return isUnconfiguredDatabaseBlock(block) || (isLinkedViewId(block.props.linkedViewId) &&
    (block.props.linkedDisplay === undefined || block.props.linkedDisplay === 'page'));
}

export function flattenDocumentBlocks(
  blocks: Block[],
  parent = '',
): Map<string, { block: Block; parent: string; index: number }> {
  const map = new Map<string, { block: Block; parent: string; index: number }>();
  function visit(list: Block[], parent: string, depth: number) {
    if (depth > 64) throw new Error('Document nesting exceeds 64 levels');
    list.forEach((block, index) => {
      if (
        !block ||
        !isDocumentBlockId(block.id) ||
        map.has(block.id) ||
        !DOCUMENT_BLOCK_TYPES.has(block.type) ||
        !Array.isArray(block.content) ||
        !Array.isArray(block.children) ||
        !block.props ||
        typeof block.props !== 'object' ||
        Array.isArray(block.props)
      )
        throw new Error('Invalid document block');
      if (block.type === 'linkedDatabase' && !isLinkedDatabaseBlock(block))
        throw new Error('Invalid linked database block');
      for (const item of block.content) {
        if (item?.type === 'text') {
          if (
            typeof item.text !== 'string' ||
            !item.styles ||
            typeof item.styles !== 'object' ||
            Array.isArray(item.styles)
          )
            throw new Error('Invalid inline text');
        } else if (
          item?.type !== 'mention' ||
          !['user', 'page'].includes(item.mentionType) ||
          typeof item.id !== 'string' ||
          typeof item.name !== 'string'
        )
          throw new Error('Invalid inline mention');
      }
      map.set(block.id, { block, parent, index });
      if (map.size > 10000) throw new Error('Document exceeds 10000 blocks');
      visit(block.children, block.id, depth + 1);
    });
  }
  visit(blocks, parent, 0);
  return map;
}
