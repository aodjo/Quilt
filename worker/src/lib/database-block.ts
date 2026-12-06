import type { Block } from '../../../client/src/lib/editor/block-types';
import { isParseError, parseContent } from '../../../client/src/lib/editor/serialization';
import { containsLinkedView, isUnconfiguredDatabaseBlock } from './database-linked';
import { flattenDocumentBlocks } from './document-blocks';

export const DATABASE_BLOCK_MODES = ['inline', 'page', 'form', 'map', 'feed', 'dashboard'] as const;
export type DatabaseBlockMode = (typeof DATABASE_BLOCK_MODES)[number];
export const DASHBOARD_NAME_LIMIT = 100;

export interface DatabaseBlockRequest {
  id: string;
  anchorId: string;
  mode: DatabaseBlockMode;
  dashboardName?: string;
}

export class DatabaseBlockConflict extends Error {}

export function databaseBlockResult(id: string) {
  return { sourceId: id, linkId: id, blockId: `linked_${id}` };
}

/** Retain canonical stored blocks verbatim. Only older Markdown needs to be parsed. */
export function readDatabaseBlockDocument(content: string): Block[] {
  try {
    const trimmed = content.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      const raw = JSON.parse(content) as Block[];
      flattenDocumentBlocks(raw);
      return raw;
    }
    if (trimmed.startsWith('{')) {
      const raw = JSON.parse(content);
      if (raw?.format !== 'markdown' || typeof raw.content !== 'string')
        throw new Error('Invalid document');
      if (!raw.content.trim()) return [];
    }
    const blocks = parseContent(content);
    if (!isParseError(blocks)) return blocks;
  } catch {
    // Reject unknown document formats instead of rewriting a normalized preview.
  }
  throw new DatabaseBlockConflict('The document cannot be read');
}

export function insertDatabaseBlock(
  blocks: Block[],
  { id, anchorId, mode }: DatabaseBlockRequest,
  allowUninitialized = false,
): Block[] {
  const { blockId } = databaseBlockResult(id);
  const paragraphId = `paragraph_${mode === 'form' ? crypto.randomUUID() : id}`;
  const positions = flattenDocumentBlocks(blocks);
  if (positions.has(blockId) || positions.has(paragraphId) || containsLinkedView(blocks, id))
    throw new DatabaseBlockConflict('The database block identifier is already in use');
  const database: Block = {
    id: blockId,
    type: 'linkedDatabase',
    props: { linkedViewId: id, ...(mode === 'page' && { linkedDisplay: 'page' }) },
    content: [],
    children: [],
  };
  const paragraph: Block = {
    id: paragraphId, type: 'paragraph', props: {}, content: [], children: [],
  };
  const anchor = positions.get(anchorId);
  if (!anchor) {
    if (allowUninitialized && blocks.length === 0) return [database, paragraph];
    throw new DatabaseBlockConflict('The insertion paragraph is no longer here');
  }
  const placeholder = mode === 'inline' && isUnconfiguredDatabaseBlock(anchor.block);
  if (
    (anchor.block.type !== 'paragraph' && !placeholder) ||
    anchor.block.children.length ||
    anchor.block.content.some((item) => item.type !== 'text' || item.text.length > 0)
  )
    throw new DatabaseBlockConflict('The insertion paragraph is no longer empty');

  let replacement = [database];
  for (let position = anchor; ; ) {
    const parent = positions.get(position.parent);
    const siblings = parent?.block.children ?? blocks;
    if (position === anchor && position.index === siblings.length - 1) {
      if (positions.size >= 10_000) throw new DatabaseBlockConflict('Document block limit exceeded');
      replacement.push(paragraph);
    }
    const updated = [
      ...siblings.slice(0, position.index),
      ...replacement,
      ...siblings.slice(position.index + 1),
    ];
    if (!parent) return updated;
    replacement = [{ ...parent.block, children: updated }];
    position = parent;
  }
}
