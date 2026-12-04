/**
 * Utility functions for block manipulation and ID generation.
 *
 * Provides common operations used throughout the editor including
 * unique ID generation, block creation, and tree traversal.
 */
import type { Block, BlockType, BlockProps, InlineContent } from './block-types';

/** Counter for ensuring unique IDs within the same millisecond. */
let counter = 0;

/**
 * Generates a unique identifier for blocks.
 *
 * Combines timestamp, counter, and random components to ensure
 * uniqueness even when called multiple times per millisecond.
 *
 * @returns A unique string identifier
 */
export function generateId(): string {
  return `${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Creates a new block with sensible defaults.
 *
 * Generates a unique ID and sets default props for text color,
 * background color, and alignment. Optional parameters allow
 * customizing the block's initial state.
 *
 * @param type - Block type, defaults to 'paragraph'
 * @param opts - Optional configuration
 * @param opts.props - Partial block props to override defaults
 * @param opts.content - Initial inline content array
 * @param opts.children - Initial child blocks array
 * @returns A new Block with generated ID and merged options
 */
export function createBlock(
  type: BlockType = 'paragraph',
  opts?: { props?: Partial<BlockProps>; content?: InlineContent[]; children?: Block[] },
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

/**
 * Creates a deep copy of an object using JSON serialization.
 *
 * Suitable for plain objects without functions, undefined values,
 * or circular references. Used for undo/redo history snapshots.
 *
 * @param obj - Object to clone
 * @returns A deep copy of the input object
 */
export function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Flattens a hierarchical block tree into a single array.
 *
 * Recursively traverses all blocks and their children,
 * returning them in document order (parent before children).
 *
 * @param blocks - Array of blocks, possibly with children
 * @returns Flat array containing all blocks from the tree
 */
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

/**
 * Finds the index of a block by its ID.
 *
 * @param blocks - Array of blocks to search
 * @param id - Block ID to find
 * @returns Index of the block, or -1 if not found
 */
export function findBlockIndex(blocks: Block[], id: string): number {
  return blocks.findIndex((b) => b.id === id);
}

/**
 * Checks if block content is effectively empty.
 *
 * Returns true if the content array is empty, or if all
 * text content items have empty strings (mentions are
 * considered non-empty).
 *
 * @param content - Array of inline content to check
 * @returns True if the content is empty or has no text
 */
export function isContentEmpty(content: InlineContent[]): boolean {
  return content.length === 0 || content.every((c) => c.type === 'mention' || c.text === '');
}
