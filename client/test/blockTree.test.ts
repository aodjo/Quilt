import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blk, txt } from './helpers.ts';
import { parseContent, serializeBlocks } from '../src/lib/editor/serialization.ts';
import { documentOutline, duplicateTree, editSiblings, listMarker, moveBlocks, replaceVisibleRange } from '../src/lib/editor/blockTree.ts';

function fixture() {
  const inner = blk('c', 'numberedListItem', { content: [txt('inner')] });
  const first = blk('b', 'numberedListItem', { children: [inner] });
  const second = blk('d', 'numberedListItem');
  return [blk('a', 'toggle', { children: [first, second] }), blk('e', 'paragraph')];
}

test('folding only affects the visible outline and numbering restarts at each level', () => {
  const roots = fixture();
  const saved = serializeBlocks(roots);
  assert.deepEqual(documentOutline(roots, new Set(['a'])).blocks.map(b => b.id), ['a', 'e']);
  const { rows } = documentOutline(parseContent(saved), new Set());
  assert.deepEqual(rows.map(r => r.depth), [0, 1, 2, 1, 0]);
  assert.deepEqual(rows.slice(1,4).map(r => listMarker(r.ordinal, r.listDepth)), ['1.', 'a.', '2.']);
  assert.equal(serializeBlocks(roots), saved);
});

test('moving a subtree preserves descendants and rejects cycles or missing targets', () => {
  const roots = fixture();
  for (const target of ['a', 'b', 'c', 'missing'])
    assert.equal(moveBlocks(roots, ['a'], target, 'inside'), roots);
  const moved = moveBlocks(roots, ['b', 'c'], 'e', 'firstChild');
  assert.equal(moved[1].children[0], roots[0].children[0]);
  assert.equal(moved[1].children.length, 1);
  assert.equal(moved[0].children[0].id, 'd');
  assert.equal(roots[0].children.length, 2);
  const edited = editSiblings(roots, 'c', () => []);
  assert.equal(edited[0].children[0].children.length, 0);
  assert.equal(edited[1], roots[1]);
});

test('cross-level text replacement keeps unselected children and siblings', () => {
  const roots = fixture();
  const replacement = blk('a', 'paragraph', { content: [txt('joined')] });
  const next = replaceVisibleRange(roots, ['a','b'], [replacement]);
  assert.deepEqual(next[0].children.map(b => b.id), ['c','d']);
  assert.equal(next[1], roots[1]);
  assert.equal(replaceVisibleRange(roots, ['a','stale'], [replacement]), roots);
  assert.equal(replaceVisibleRange(roots, ['a'], []), roots);
});

test('copies have independent content and new ids throughout the subtree', () => {
  const roots = fixture();
  const copy = duplicateTree(roots[0]);
  const { blocks } = documentOutline([...roots, copy], new Set());
  assert.equal(new Set(blocks.map(b => b.id)).size, 9);
  copy.children[0].children[0].content.length = 0;
  assert.equal(roots[0].children[0].children[0].content.length, 1);
});
