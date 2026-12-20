import type { Block } from './block-types';

export interface OutlineRow {
  block: Block;
  depth: number;
  parent?: Block;
  previous?: Block;
  next?: Block;
  ordinal: number;
  listDepth: number;
}

export function documentOutline(roots: Block[], closed: ReadonlySet<string>) {
  const rows: OutlineRow[] = [];
  function visit(siblings: Block[], depth: number, listDepth: number, parent?: Block) {
    let ordinal = 0;
    siblings.forEach((block, index) => {
      ordinal = block.type === 'numberedListItem' ? ordinal + 1 : 0;
      rows.push({ block, depth, parent, previous: siblings[index - 1], next: siblings[index + 1], ordinal, listDepth });
      if (block.children.length && !(block.type === 'toggle' && closed.has(block.id))) {
        visit(block.children, depth + 1, listDepth + Number(block.type.endsWith('ListItem')), block);
      }
    });
  }
  visit(roots, 0, 0);
  return { rows, blocks: rows.map(({ block }) => block) };
}

// Only copy the path to a changed sibling list. Unaffected branches keep their identities.
export function editSiblings(
  blocks: Block[], id: string, edit: (list: Block[], index: number, depth: number) => Block[], depth = 0,
): Block[] {
  const index = blocks.findIndex((block) => block.id === id);
  if (index >= 0) return edit(blocks, index, depth);
  for (const [i, block] of blocks.entries()) {
    if (!block.children.length) continue;
    const children = editSiblings(block.children, id, edit, depth + 1);
    if (children === block.children) continue;
    const result = blocks.slice();
    result[i] = { ...block, children };
    return result;
  }
  return blocks;
}

export function detachBlocks(blocks: Block[], ids: ReadonlySet<string>, removed: Block[] = []): Block[] {
  const result: Block[] = [];
  let changed = false;
  for (const block of blocks) {
    if (ids.has(block.id)) {
      removed.push(block);
      changed = true;
    } else {
      const children = block.children.length ? detachBlocks(block.children, ids, removed) : block.children;
      changed ||= children !== block.children;
      result.push(children === block.children ? block : { ...block, children });
    }
  }
  return changed ? result : blocks;
}

function height(block: Block): number {
  return 1 + block.children.reduce((max, child) => Math.max(max, height(child)), 0);
}

export type MovePosition = 'before' | 'after' | 'inside' | 'firstChild';

// For a selected range, only its outside neighbors are valid destinations.
// Moving into an open branch places the group at the nearest visible edge.
export function keyboardMove(
  first: OutlineRow, last: OutlineRow, key: 'Tab' | 'ArrowUp' | 'ArrowDown',
  shift: boolean, closed: ReadonlySet<string>,
): { target: Block; position: MovePosition } | undefined {
  if (first.parent !== last.parent) return;
  if (key === 'Tab') {
    const target = shift ? first.parent : first.previous;
    return target && { target, position: shift ? 'after' : 'inside' };
  }
  const up = key === 'ArrowUp';
  const adjacent = up ? first.previous : last.next;
  if (adjacent && !closed.has(adjacent.id) && (adjacent.type === 'toggle' || adjacent.children.length)) {
    return { target: adjacent, position: up ? 'inside' : 'firstChild' };
  }
  const target = adjacent ?? first.parent;
  return target && { target, position: up ? 'before' : 'after' };
}

export function moveBlocks(
  blocks: Block[], ids: string[], targetId: string, position: MovePosition,
): Block[] {
  const moving: Block[] = [];
  const remaining = detachBlocks(blocks, new Set(ids), moving);
  if (!moving.length) return blocks;
  const result = editSiblings(remaining, targetId, (list, index, depth) => {
    const target = list[index];
    const inside = position === 'inside' || position === 'firstChild';
    if (inside && ['linkedDatabase', 'mathBlock', 'urlEmbed', 'codeBlock'].includes(target.type)) return list;
    if (moving.some((block) => depth + Number(inside) + height(block) > 64)) return list;
    const next = list.slice();
    if (inside) next[index] = { ...target, children: position === 'firstChild' ? [...moving, ...target.children] : [...target.children, ...moving] };
    else next.splice(index + Number(position === 'after'), 0, ...moving);
    return next;
  });
  // The target can disappear if it is a descendant of a dragged block.
  return result === remaining ? blocks : result;
}

export function listMarker(ordinal: number, depth: number) {
  if (!ordinal) return ['•', '◦', '▪'][depth % 3];
  if (depth % 3 === 0) return ordinal + '.';
  let label = '';
  if (depth % 3 === 1) {
    for (let n = ordinal; n > 0; n = Math.floor((n - 1) / 26))
      label = String.fromCharCode(97 + (n - 1) % 26) + label;
  } else {
    const roman = [[1000,'m'],[900,'cm'],[500,'d'],[400,'cd'],[100,'c'],[90,'xc'],[50,'l'],[40,'xl'],
      [10,'x'],[9,'ix'],[5,'v'],[4,'iv'],[1,'i']] as const;
    for (const [value, digits] of roman) {
      label += digits.repeat(Math.floor(ordinal / value));
      ordinal %= value;
    }
  }
  return label + '.';
}

// Text selection consumes the visible rows only. Promote unselected descendants
// instead of treating a partial selection like deletion of the entire subtree.
export function replaceVisibleRange(roots: Block[], ids: string[], replacements: Block[]): Block[] {
  if (!ids.length || !replacements.length) return roots;
  const consumed = new Set(ids.slice(1));
  let found = false;
  function visit(blocks: Block[]): Block[] {
    const next: Block[] = [];
    let changed = false;
    for (const block of blocks) {
      const children = block.children.length ? visit(block.children) : block.children;
      if (block.id === ids[0]) {
        found = true;
        changed = true;
        next.push({ ...replacements[0], children }, ...replacements.slice(1));
      } else if (consumed.delete(block.id)) {
        changed = true;
        next.push(...children);
      } else {
        changed ||= children !== block.children;
        next.push(children === block.children ? block : { ...block, children });
      }
    }
    return changed ? next : blocks;
  }
  const result = visit(roots);
  return found && !consumed.size ? result : roots;
}

export function duplicateTree(block: Block): Block {
  return { ...block, props: structuredClone(block.props), content: structuredClone(block.content), id: crypto.randomUUID(), children: block.children.map(duplicateTree) };
}
