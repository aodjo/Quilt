import { contentToText, isSameStyles } from './inline';
import type { Block, InlineContent } from './block-types';

type InlineChange = {
  kind: 'unchanged' | 'added' | 'removed';
  content: InlineContent[];
};

export type HistoryBlockChange =
  | { kind: 'added' | 'moved' }
  | { kind: 'removed'; ordinal?: number }
  | { kind: 'edited'; inline?: InlineChange[]; moved?: boolean };

type InlineRun = { item: InlineContent; key: string };
type InlineToken = InlineRun & { value: string };
type MatchRun = { before: number; after: number; length: number };
type BlockPosition = { block: Block; parent: Block | undefined; index: number };

// The trace is bounded by edit distance, and a comparison budget limits walking
// long, similar texts with a large number of differences.
const MAX_TEXT_EDIT_DISTANCE = 128;
const MAX_TOKENIZED_TEXT = 120_000;
const legacyId = /^legacy-\d+-[a-z0-9]+-\d+$/;
const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined;

function inlineRuns(content: InlineContent[]): InlineRun[] {
  const runs: InlineRun[] = [];
  for (const item of content) {
    if (item.type === 'mention') {
      runs.push({ item, key: JSON.stringify([item.mentionType, item.id, item.name]) });
      continue;
    }
    if (!item.text) continue;
    const previous = runs.at(-1)?.item;
    if (previous?.type === 'text' && !item.styles?.latex && isSameStyles(previous.styles, item.styles)) {
      previous.text += item.text;
      continue;
    }
    // Flags which are absent or disabled have the same meaning as in isSameStyles.
    const key = JSON.stringify(Object.entries(item.styles ?? {}).filter(([, value]) => !!value).sort());
    runs.push({ item: { ...item }, key });
  }
  return runs;
}

function inlineTokens(runs: InlineRun[]): InlineToken[] {
  const tokens: InlineToken[] = [];
  for (const run of runs) {
    const { item } = run;
    if (item.type === 'mention' || item.styles?.latex) {
      tokens.push({ ...run, value: item.type === 'mention' ? '' : item.text });
    } else if (graphemes && /[\u0080-\uFFFF]/.test(item.text)) {
      for (const { segment } of graphemes.segment(item.text)) tokens.push({ ...run, value: segment });
    } else {
      for (const value of item.text) tokens.push({ ...run, value });
    }
  }
  return tokens;
}

function sameToken(a: InlineToken, b: InlineToken): boolean {
  return a.item.type === b.item.type && a.key === b.key && a.value === b.value;
}

function previousDiagonal(diagonal: number, distance: number, frontier: Int32Array, base: number) {
  return diagonal === -distance ||
    (diagonal !== distance && frontier[base + diagonal - 1] < frontier[base + diagonal + 1])
    ? diagonal + 1 : diagonal - 1;
}

function traceMatches(trace: Int32Array[], base: number, start: number, before: number, after: number) {
  const matches: MatchRun[] = [];
  for (let distance = trace.length - 1; distance > 0; distance--) {
    const diagonal = before - after;
    const frontier = trace[distance - 1];
    const previous = previousDiagonal(diagonal, distance, frontier, base);
    const previousBefore = frontier[base + previous];
    const previousAfter = previousBefore - previous;
    const length = Math.min(before - previousBefore, after - previousAfter);
    if (length > 0) matches.push({ before: start + before - length, after: start + after - length, length });
    before = previousBefore;
    after = previousAfter;
  }
  if (before > 0) matches.push({ before: start, after: start, length: before });
  return matches.reverse();
}

/** Bounded Myers search. With no nearby alignment, diff the changed span as one replacement. */
function findMiddleMatches(
  before: InlineToken[],
  after: InlineToken[],
  start: number,
  suffix: number,
): MatchRun[] {
  const oldLength = before.length - start - suffix;
  const newLength = after.length - start - suffix;
  const maxDistance = Math.min(MAX_TEXT_EDIT_DISTANCE, oldLength + newLength);
  if (!oldLength || !newLength || Math.abs(oldLength - newLength) > maxDistance) return [];

  const base = maxDistance + 1;
  const trace: Int32Array[] = [];
  let frontier = new Int32Array(base * 2 + 1);
  let remaining = 16 * (oldLength + newLength) + MAX_TEXT_EDIT_DISTANCE ** 2;
  for (let distance = 0; distance <= maxDistance; distance++) {
    const next = new Int32Array(frontier.length);
    trace.push(next);
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const previous = previousDiagonal(diagonal, distance, frontier, base);
      let x = frontier[base + previous] + (previous < diagonal ? 1 : 0);
      let y = x - diagonal;
      while (x < oldLength && y < newLength && sameToken(before[start + x], after[start + y])) {
        if (--remaining < 0) return [];
        x++;
        y++;
      }
      next[base + diagonal] = x;
      if (x >= oldLength && y >= newLength) return traceMatches(trace, base, start, x, y);
    }
    frontier = next;
  }
  return [];
}

function diffTokens(
  beforeRuns: InlineRun[],
  afterRuns: InlineRun[],
  appendChange: (kind: InlineChange['kind'], content: InlineContent[]) => void,
) {
  const before = inlineTokens(beforeRuns);
  const after = inlineTokens(afterRuns);
  let prefix = 0;
  let suffix = 0;
  const sharedLength = Math.min(before.length, after.length);
  while (prefix < sharedLength && sameToken(before[prefix], after[prefix])) prefix++;
  while (suffix < sharedLength - prefix &&
    sameToken(before[before.length - suffix - 1], after[after.length - suffix - 1])) suffix++;
  if (prefix === before.length && prefix === after.length) return;

  const append = (kind: InlineChange['kind'], tokens: InlineToken[], start: number, end: number) => {
    if (start === end) return;
    const content: InlineContent[] = [];
    let previousKey: string | undefined;
    for (let index = start; index < end; index++) {
      const { item, key, value } = tokens[index];
      const previous = content.at(-1);
      if (item.type === 'mention') content.push({ ...item });
      else if (!item.styles?.latex && previous?.type === 'text' && previousKey === key) previous.text += value;
      else content.push({ ...item, text: value });
      previousKey = key;
    }
    appendChange(kind, content);
  };

  const matches = findMiddleMatches(before, after, prefix, suffix);
  append('unchanged', after, 0, prefix);
  let oldEnd = prefix;
  let newEnd = prefix;
  for (const match of matches) {
    append('removed', before, oldEnd, match.before);
    append('added', after, newEnd, match.after);
    append('unchanged', after, match.after, match.after + match.length);
    oldEnd = match.before + match.length;
    newEnd = match.after + match.length;
  }
  append('removed', before, oldEnd, before.length - suffix);
  append('added', after, newEnd, after.length - suffix);
  append('unchanged', after, after.length - suffix, after.length);
}

function diffInline(before: InlineRun[], after: InlineRun[]): InlineChange[] | undefined {
  function sameRun(a: InlineRun, b: InlineRun) {
    return a.key === b.key && a.item.type === b.item.type &&
      (a.item.type === 'mention' || (b.item.type === 'text' && a.item.text === b.item.text));
  }
  let prefix = 0;
  let suffix = 0;
  const sharedLength = Math.min(before.length, after.length);
  while (prefix < sharedLength && sameRun(before[prefix], after[prefix])) prefix++;
  if (prefix === before.length && prefix === after.length) return;
  while (suffix < sharedLength - prefix &&
    sameRun(before[before.length - 1 - suffix], after[after.length - 1 - suffix])) suffix++;
  const oldMiddle = before.slice(prefix, before.length - suffix);
  const newMiddle = after.slice(prefix, after.length - suffix);
  const runSize = (runs: InlineRun[]) =>
    runs.reduce((sum, { item }) => sum + (item.type === 'text' ? item.text.length : 1), 0);
  const changes: InlineChange[] = [];
  const appendChange = (kind: InlineChange['kind'], content: InlineContent[]) => {
    if (!content.length) return;
    const previous = changes.at(-1);
    if (previous?.kind === kind) previous.content = previous.content.concat(content);
    else changes.push({ kind, content });
  };
  const appendRuns = (kind: InlineChange['kind'], runs: InlineRun[]) =>
    appendChange(kind, runs.map(({ item }) => ({ ...item })));
  appendRuns('unchanged', after.slice(0, prefix));
  if (runSize(oldMiddle) + runSize(newMiddle) > MAX_TOKENIZED_TEXT) {
    appendRuns('removed', oldMiddle);
    appendRuns('added', newMiddle);
  } else {
    diffTokens(oldMiddle, newMiddle, appendChange);
  }
  appendRuns('unchanged', after.slice(after.length - suffix));
  return changes.some(({ kind }) => kind !== 'unchanged') ? changes : undefined;
}

function indexBlocks(blocks: Block[]) {
  const positions = new Map<string, BlockPosition>();
  function visit(siblings: Block[], parent: Block | undefined) {
    siblings.forEach((block, index) => {
      positions.set(block.id, { block, parent, index });
      visit(block.children, block);
    });
  }
  visit(blocks, undefined);
  return positions;
}

/** Block order keeps the longest set of surviving siblings still in relative order. */
function orderedSiblings(positions: number[]): Set<number> {
  const tails: number[] = [];
  const predecessors: number[] = [];
  positions.forEach((position, index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (positions[tails[middle]] < position) low = middle + 1;
      else high = middle;
    }
    predecessors[index] = low > 0 ? tails[low - 1] : -1;
    tails[low] = index;
  });
  const ordered = new Set<number>();
  for (let index = tails.at(-1) ?? -1; index >= 0; index = predecessors[index]) ordered.add(index);
  return ordered;
}

function propsKey(props: Block['props']): string {
  return JSON.stringify(Object.entries(props).filter(([key, value]) =>
    value !== undefined &&
    !(key === 'textAlignment' && value === 'left') &&
    !((key === 'textColor' || key === 'backgroundColor') && value === 'default') &&
    !(key === 'checked' && value === false),
  ).sort());
}

function likelyLegacyEdit(before: Block, after: Block): boolean {
  const oldText = contentToText(before.content);
  const newText = contentToText(after.content);
  if (oldText === newText) return !!oldText || before.type === after.type;
  if (before.type !== after.type) return false;
  const window = Math.min(12, Math.min(oldText.length, newText.length));
  return window >= 3 && (oldText.slice(0, window) === newText.slice(0, window) ||
    oldText.slice(-window) === newText.slice(-window));
}

export function compareDocumentVersions(before: Block[], after: Block[]): {
  blocks: Block[];
  changes: Map<string, HistoryBlockChange>;
} {
  const beforePositions = indexBlocks(before);
  const afterPositions = indexBlocks(after);
  const afterByBefore = new Map<string, Block>();
  const beforeByAfter = new Map<string, Block>();
  const moves = new Set<string>();
  const changes = new Map<string, HistoryBlockChange>();

  const pair = (oldBlock: Block, newBlock: Block) => {
    afterByBefore.set(oldBlock.id, newBlock);
    beforeByAfter.set(newBlock.id, oldBlock);
  };
  for (const [id, position] of afterPositions) {
    const old = beforePositions.get(id);
    if (old) pair(old.block, position.block);
  }

  const signature = (block: Block) => JSON.stringify([
    block.type, propsKey(block.props),
    inlineRuns(block.content).map(({ item, key }) => [item.type, key, item.type === 'text' ? item.text : '']),
  ]);
  function matchLegacySiblings(oldSiblings: Block[], newSiblings: Block[]) {
    const oldMissing = (block: Block) => legacyId.test(block.id) && !afterByBefore.has(block.id);
    const newMissing = (block: Block) => legacyId.test(block.id) && !beforeByAfter.has(block.id);
    const candidates = new Map<string, { blocks: Block[]; next: number }>();
    for (const block of oldSiblings.filter(oldMissing)) {
      const key = signature(block);
      const entry = candidates.get(key) ?? { blocks: [], next: 0 };
      entry.blocks.push(block);
      candidates.set(key, entry);
    }
    if (candidates.size === 0) return;
    for (const block of newSiblings.filter(newMissing)) {
      const entry = candidates.get(signature(block));
      const previous = entry?.blocks[entry.next];
      if (entry && previous) {
        entry.next++;
        pair(previous, block);
      }
    }

    // Only compare unmatched legacy blocks inside the same gaps between
    // established sibling matches. Stable IDs never use a text fallback.
    const oldIndexes = new Map(oldSiblings.map((block, index) => [block.id, index]));
    const linked = newSiblings.flatMap((block, newIndex) => {
      const previous = beforeByAfter.get(block.id);
      const oldIndex = previous ? oldIndexes.get(previous.id) : undefined;
      return oldIndex === undefined ? [] : [{ oldIndex, newIndex }];
    });
    const ordered = orderedSiblings(linked.map(({ oldIndex }) => oldIndex));
    const anchors = linked.filter((_, index) => ordered.has(index));
    anchors.push({ oldIndex: oldSiblings.length, newIndex: newSiblings.length });
    let oldStart = 0;
    let newStart = 0;
    for (const { oldIndex, newIndex } of anchors) {
      const oldGap = oldSiblings.slice(oldStart, oldIndex).filter(oldMissing);
      const newGap = newSiblings.slice(newStart, newIndex).filter(newMissing);
      oldStart = oldIndex + 1;
      newStart = newIndex + 1;
      const sameLength = oldGap.length === newGap.length;
      for (let index = 0; index < Math.min(oldGap.length, newGap.length); index++) {
        const oldBlock = oldGap[index];
        const newBlock = newGap[index];
        if ((sameLength && oldBlock.type === newBlock.type) || likelyLegacyEdit(oldBlock, newBlock))
          pair(oldBlock, newBlock);
      }
    }
  }

  function matchLegacyTree(oldSiblings: Block[], newSiblings: Block[]) {
    matchLegacySiblings(oldSiblings, newSiblings);
    for (const block of newSiblings)
      if (block.children.length) matchLegacyTree(beforeByAfter.get(block.id)?.children ?? [], block.children);
  }
  matchLegacyTree(before, after);

  function detectMoves(siblings: Block[], parent: Block | undefined) {
    const comparable: Array<{ id: string; oldIndex: number }> = [];
    for (const block of siblings) {
      const previous = beforeByAfter.get(block.id);
      if (previous) {
        const position = beforePositions.get(previous.id)!;
        const mappedParent = position.parent && afterByBefore.get(position.parent.id);
        if ((position.parent && !mappedParent) || mappedParent !== parent) moves.add(block.id);
        else comparable.push({ id: block.id, oldIndex: position.index });
      }
      detectMoves(block.children, block);
    }
    const ordered = orderedSiblings(comparable.map(({ oldIndex }) => oldIndex));
    comparable.forEach(({ id }, index) => {
      if (!ordered.has(index)) moves.add(id);
    });
  }
  detectMoves(after, undefined);

  function renderSiblings(oldSiblings: Block[], newSiblings: Block[], parent: Block | undefined): Block[] {
    const removedBefore = new Map<string, Block[]>();
    let removed: Block[] = [];
    let ordinal = 0;
    for (const block of oldSiblings) {
      ordinal = block.type === 'numberedListItem' ? ordinal + 1 : 0;
      const next = afterByBefore.get(block.id);
      if (!next) {
        changes.set(block.id, ordinal > 0 ? { kind: 'removed', ordinal } : { kind: 'removed' });
        removed.push({ ...block, children: renderSiblings(block.children, [], undefined) });
      } else if (removed.length && afterPositions.get(next.id)?.parent === parent &&
                 newSiblings.length > 0) {
        removedBefore.set(next.id, removed);
        removed = [];
      }
    }
    const blocks: Block[] = [];
    for (const block of newSiblings) {
      blocks.push(...(removedBefore.get(block.id) ?? []));
      const previous = beforeByAfter.get(block.id);
      if (!previous) changes.set(block.id, { kind: 'added' });
      else {
        const inline = diffInline(inlineRuns(previous.content), inlineRuns(block.content));
        const moved = moves.has(block.id);
        if (inline || previous.type !== block.type || propsKey(previous.props) !== propsKey(block.props)) {
          changes.set(block.id, { kind: 'edited', ...(inline && { inline }), ...(moved && { moved }) });
        } else if (moved) changes.set(block.id, { kind: 'moved' });
      }
      blocks.push({ ...block, children: renderSiblings(previous?.children ?? [], block.children, block) });
    }
    blocks.push(...removed);
    return blocks;
  }

  return { blocks: renderSiblings(before, after, undefined), changes };
}
