import * as Y from 'yjs';
import type { Block, InlineContent, TextStyle } from '../../client/src/lib/editor/types';
export { Y };

export const LOCAL_EDIT = Symbol('quilt-local-edit');
const TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'codeBlock',
  'quote',
  'mathBlock',
  'urlEmbed',
]);
const STYLE_KEYS = new Set([
  'bold',
  'italic',
  'code',
  'underline',
  'strikethrough',
  'textColor',
  'backgroundColor',
  'link',
  'latex',
]);
type Unit = {
  value: string | { mention: Extract<InlineContent, { type: 'mention' }> };
  attributes: Record<string, unknown>;
  length: number;
};
type LeafSnapshot = { units: Unit[]; positions: Y.RelativePosition[]; text: Y.Text };
export interface DocumentSnapshot {
  blocks: Block[];
  leaves: Map<string, LeafSnapshot>;
}

function units(content: InlineContent[]): Unit[] {
  return content.flatMap<Unit>((item) =>
    item.type === 'mention'
      ? [{ value: { mention: { ...item } }, attributes: {}, length: 1 }]
      : Array.from(item.text).map((value) => ({
          value,
          attributes: { ...item.styles },
          length: value.length,
        })),
  );
}
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function textUnits(text: Y.Text): Unit[] {
  return text
    .toDelta()
    .flatMap((d: { insert: string | Unit['value']; attributes?: Record<string, unknown> }) => {
      const attributes = d.attributes ?? {};
      if (typeof d.insert === 'string')
        return Array.from(d.insert).map((value) => ({ value, attributes, length: value.length }));
      return [{ value: d.insert, attributes, length: 1 }];
    });
}
function safeStyles(attributes: Record<string, unknown>): TextStyle {
  return Object.fromEntries(
    Object.entries(attributes).filter(
      ([key, value]) =>
        STYLE_KEYS.has(key) &&
        (typeof value === 'boolean' || typeof value === 'string') &&
        (key !== 'link' ||
          (typeof value === 'string' && /^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(value))),
    ),
  ) as TextStyle;
}
function inline(text: Y.Text): InlineContent[] {
  const result: InlineContent[] = [];
  for (const unit of textUnits(text)) {
    if (typeof unit.value !== 'string') {
      const m = unit.value?.mention;
      if (
        !m ||
        m.type !== 'mention' ||
        !['user', 'page'].includes(m.mentionType) ||
        typeof m.id !== 'string' ||
        typeof m.name !== 'string'
      )
        throw new Error('Invalid mention');
      result.push({ ...m });
      continue;
    }
    const styles = safeStyles(unit.attributes),
      previous = result.at(-1);
    if (previous?.type === 'text' && same(previous.styles, styles)) previous.text += unit.value;
    else result.push({ type: 'text', text: unit.value, styles });
  }
  return result;
}
function flat(
  blocks: Block[],
  parent = '',
): Map<string, { block: Block; parent: string; index: number }> {
  const map = new Map<string, { block: Block; parent: string; index: number }>();
  function visit(list: Block[], parent: string, depth: number) {
    if (depth > 64) throw new Error('Document nesting exceeds 64 levels');
    list.forEach((block, index) => {
      if (
        !block ||
        typeof block.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(block.id) ||
        map.has(block.id) ||
        !TYPES.has(block.type) ||
        !Array.isArray(block.content) ||
        !Array.isArray(block.children) ||
        !block.props ||
        typeof block.props !== 'object' ||
        Array.isArray(block.props)
      )
        throw new Error('Invalid document block');
      for (const item of block.content) {
        if (item.type === 'text') {
          if (
            typeof item.text !== 'string' ||
            !item.styles ||
            typeof item.styles !== 'object' ||
            Array.isArray(item.styles)
          )
            throw new Error('Invalid inline text');
        } else if (
          item.type !== 'mention' ||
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
export function validateBlocks(blocks: Block[]) {
  flat(blocks);
}
export function readBlocks(doc: Y.Doc): Block[] {
  const nodes = doc.getMap<Y.Map<unknown>>('blocks');
  if (nodes.size > 10000) throw new Error('Document exceeds 10000 blocks');
  const children = new Map<string, Array<{ block: Block; order: number }>>();
  for (const [id, node] of nodes) {
    if (
      !(node instanceof Y.Map) ||
      !(node.get('text') instanceof Y.Text) ||
      !TYPES.has(node.get('type') as string)
    )
      throw new Error('Invalid shared block');
    const parent = node.get('parent');
    if (
      typeof parent !== 'string' ||
      typeof node.get('order') !== 'number' ||
      !Number.isFinite(node.get('order'))
    )
      throw new Error('Invalid shared position');
    let ancestor = parent,
      depth = 0;
    while (ancestor && nodes.has(ancestor)) {
      if (ancestor === id || ++depth > 64) throw new Error('Cyclic shared blocks');
      ancestor = nodes.get(ancestor)!.get('parent') as string;
    }
    const props = node.get('props');
    if (!(props instanceof Y.Map)) throw new Error('Invalid block properties');
    const block: Block = {
      id,
      type: node.get('type') as Block['type'],
      props: props.toJSON(),
      content: inline(node.get('text') as Y.Text),
      children: [],
    };
    const key = nodes.has(parent) ? parent : '';
    const list = children.get(key) ?? [];
    list.push({ block, order: node.get('order') as number });
    children.set(key, list);
  }
  function build(parent: string): Block[] {
    return (children.get(parent) ?? [])
      .sort((a, b) => a.order - b.order || a.block.id.localeCompare(b.block.id))
      .map(({ block }) => ({ ...block, children: build(block.id) }));
  }
  return build('');
}
export function captureDocument(doc: Y.Doc): DocumentSnapshot {
  const leaves = new Map<string, LeafSnapshot>();
  for (const [id, node] of doc.getMap<Y.Map<unknown>>('blocks')) {
    const text = node.get('text') as Y.Text,
      value = textUnits(text);
    let index = 0;
    const positions = value.map((unit) => {
      const position = Y.createRelativePositionFromTypeIndex(text, index);
      index += unit.length;
      return position;
    });
    positions.push(Y.createRelativePositionFromTypeIndex(text, index, -1));
    leaves.set(id, { units: value, positions, text });
  }
  return { blocks: readBlocks(doc), leaves };
}
function insertUnits(text: Y.Text, index: number, value: Unit[]) {
  for (const unit of value) {
    if (typeof unit.value === 'string') text.insert(index, unit.value, unit.attributes);
    else text.insertEmbed(index, unit.value, unit.attributes);
    index += unit.length;
  }
}
/** Apply an editor snapshot using item-relative positions, including IME-delayed edits. */
function patchText(doc: Y.Doc, previous: LeafSnapshot, next: InlineContent[]) {
  const old = previous.units,
    value = units(next),
    text = previous.text;
  let prefix = 0,
    suffix = 0;
  while (
    prefix < old.length &&
    prefix < value.length &&
    same(old[prefix].value, value[prefix].value)
  )
    prefix++;
  while (
    suffix < old.length - prefix &&
    suffix < value.length - prefix &&
    same(old[old.length - suffix - 1].value, value[value.length - suffix - 1].value)
  )
    suffix++;
  const locate = (i: number, exact: boolean) => {
    const relative = previous.positions[i],
      absolute = Y.createAbsolutePositionFromRelativePosition(relative, doc);
    if (!absolute || absolute.type !== text) return null;
    if (
      exact &&
      !Y.compareRelativePositions(
        Y.createRelativePositionFromTypeIndex(text, absolute.index),
        relative,
      )
    )
      return null;
    return absolute.index;
  };
  for (let i = old.length - suffix - 1; i >= prefix; i--) {
    const at = locate(i, true);
    if (at !== null) text.delete(at, old[i].length);
  }
  const at = locate(prefix, false) ?? text.length;
  insertUnits(text, at, value.slice(prefix, value.length - suffix));
  for (let i = 0; i < old.length; i++) {
    const nextIndex =
      i < prefix ? i : i >= old.length - suffix ? value.length - (old.length - i) : -1;
    if (nextIndex < 0 || same(old[i].attributes, value[nextIndex].attributes)) continue;
    const at = locate(i, true);
    if (at === null) continue;
    const changed = Object.fromEntries(
      [...new Set([...Object.keys(old[i].attributes), ...Object.keys(value[nextIndex].attributes)])]
        .filter((key) => !same(old[i].attributes[key], value[nextIndex].attributes[key]))
        .map((key) => [key, value[nextIndex].attributes[key] ?? null]),
    );
    text.format(at, old[i].length, changed);
  }
}
export function applyBlocks(
  doc: Y.Doc,
  previous: DocumentSnapshot,
  next: Block[],
  origin: unknown = LOCAL_EDIT,
) {
  const before = flat(previous.blocks),
    after = flat(next),
    nodes = doc.getMap<Y.Map<unknown>>('blocks');
  doc.transact(() => {
    for (const id of before.keys()) if (!after.has(id)) nodes.delete(id);
    const lists = new Map<string, string[]>();
    for (const [id, { parent }] of after) {
      const list = lists.get(parent) ?? [];
      list.push(id);
      lists.set(parent, list);
    }
    for (const [parent, ids] of lists) {
      const oldIds = [...before]
        .filter(([id, entry]) => entry.parent === parent && after.get(id)?.parent === parent)
        .map(([id]) => id);
      const nextExisting = ids.filter((id) => before.get(id)?.parent === parent);
      const reorder = !same(oldIds, nextExisting);
      let previousOrder = -1024;
      ids.forEach((id, index) => {
        const entry = after.get(id)!,
          old = before.get(id)?.block;
        let node = nodes.get(id);
        if (!node && old) return; // A concurrent deletion wins; never resurrect it by typing.
        const created = !node;
        if (!node) {
          node = new Y.Map();
          nodes.set(id, node);
          node.set('props', new Y.Map());
          node.set('text', new Y.Text());
        }
        if (created || old?.type !== entry.block.type) node.set('type', entry.block.type);
        if (created || before.get(id)?.parent !== parent) node.set('parent', parent);
        if (created || before.get(id)?.parent !== parent || reorder) {
          const nextAnchor = ids
            .slice(index + 1)
            .map((key) => nodes.get(key))
            .find((n) => n && (n.get('order') as number) > previousOrder);
          const right = nextAnchor ? (nextAnchor.get('order') as number) : previousOrder + 2048;
          node.set('order', reorder ? index * 1024 : (previousOrder + right) / 2);
        }
        previousOrder = node.get('order') as number;
        const props = node.get('props') as Y.Map<unknown>;
        for (const key of new Set([
          ...Object.keys(old?.props ?? {}),
          ...Object.keys(entry.block.props),
        ])) {
          const oldValue = (old?.props as Record<string, unknown> | undefined)?.[key],
            value = (entry.block.props as Record<string, unknown>)[key];
          if (!created && same(oldValue, value)) continue;
          if (value === undefined) props.delete(key);
          else props.set(key, value);
        }
        const snapshot = previous.leaves.get(id);
        if (snapshot && !same(old?.content, entry.block.content))
          patchText(doc, snapshot, entry.block.content);
        else if (created) insertUnits(node.get('text') as Y.Text, 0, units(entry.block.content));
      });
    }
  }, origin);
}
export function initializeDocument(doc: Y.Doc, blocks: Block[]) {
  if (doc.getMap('blocks').size) return;
  applyBlocks(doc, { blocks: [], leaves: new Map() }, blocks, 'initialize');
}
