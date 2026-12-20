import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Y,
  LOCAL_EDIT,
  initializeDocument,
  readBlocks,
  captureDocument,
  applyBlocks,
} from '../../worker/shared/document';
import type { Block } from '../../client/src/lib/editor/types';

const block = (text = 'hello'): Block => ({
  id: 'first',
  type: 'paragraph',
  props: {},
  content: [{ type: 'text', text, styles: {} }],
  children: [],
});
const edit = (blocks: Block[], text: string) =>
  blocks.map((b) => ({ ...b, content: [{ type: 'text' as const, text, styles: {} }] }));
const text = (doc: Y.Doc) =>
  readBlocks(doc)[0]
    .content.map((c) => (c.type === 'text' ? c.text : c.name))
    .join('');
function peers(initial = [block()]) {
  const a = new Y.Doc(),
    b = new Y.Doc();
  initializeDocument(a, initial);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  return { a, b };
}
function merge(a: Y.Doc, b: Y.Doc) {
  const update = Y.encodeStateAsUpdate(a);
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, update);
}

test('simultaneous inserts in the same text preserve both writers', () => {
  const { a, b } = peers();
  const sa = captureDocument(a),
    sb = captureDocument(b);
  applyBlocks(a, sa, edit(sa.blocks, 'hello A'));
  applyBlocks(b, sb, edit(sb.blocks, 'hello B'));
  merge(a, b);
  assert.equal(text(a), text(b));
  assert.match(text(a), /A/);
  assert.match(text(a), /B/);
});
test('an IME-delayed snapshot preserves remote inserted text already received', () => {
  const { a, b } = peers([block('안녕')]);
  const sa = captureDocument(a),
    sb = captureDocument(b);
  applyBlocks(b, sb, edit(sb.blocks, '안녕 원격'));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  applyBlocks(a, sa, edit(sa.blocks, '안녕 한글'));
  merge(a, b);
  assert.equal(text(a), text(b));
  assert.match(text(a), /원격/);
  assert.match(text(a), /한글/);
});
test('deleting baseline letters does not delete a concurrent insertion', () => {
  const { a, b } = peers([block('abc')]);
  const sa = captureDocument(a),
    sb = captureDocument(b);
  applyBlocks(b, sb, edit(sb.blocks, 'aXbc'));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  applyBlocks(a, sa, edit(sa.blocks, 'ac'));
  merge(a, b);
  assert.equal(text(a), 'aXc');
  assert.equal(text(b), 'aXc');
});
test('emoji, mentions, formatting and nested block properties round trip', () => {
  const original = block('한글👩‍💻');
  original.content[0] = {
    type: 'text',
    text: '한글👩‍💻',
    styles: { bold: true, link: 'https://example.com' },
  };
  original.content.push({ type: 'mention', mentionType: 'page', id: 'page', name: '문서' });
  original.children = [
    { ...block('child'), id: 'child', type: 'checkListItem', props: { checked: true } },
  ];
  const { a, b } = peers([original]);
  assert.deepEqual(readBlocks(b), [original]);
  const snapshot = captureDocument(a),
    next = structuredClone(snapshot.blocks);
  (next[0].content[0] as { text: string }).text = '한글👩‍💻!';
  applyBlocks(a, snapshot, next);
  merge(a, b);
  assert.deepEqual(readBlocks(b), next);
});
test('local undo preserves another author edits', () => {
  const { a, b } = peers();
  const undo = new Y.UndoManager(a.getMap('blocks'), { trackedOrigins: new Set([LOCAL_EDIT]) });
  let sa = captureDocument(a);
  applyBlocks(a, sa, edit(sa.blocks, 'hello A'));
  merge(a, b);
  const sb = captureDocument(b);
  applyBlocks(b, sb, edit(sb.blocks, 'hello A B'));
  merge(a, b);
  undo.undo();
  merge(a, b);
  assert.equal(text(a), 'hello B');
  assert.equal(text(a), text(b));
});
test('concurrent block insertions converge and a deleted block is not resurrected', () => {
  const { a, b } = peers();
  const sa = captureDocument(a),
    sb = captureDocument(b);
  applyBlocks(a, sa, [...sa.blocks, { ...block('A'), id: 'a' }]);
  applyBlocks(b, sb, [...sb.blocks, { ...block('B'), id: 'b' }]);
  merge(a, b);
  assert.deepEqual(readBlocks(a), readBlocks(b));
  assert.equal(readBlocks(a).length, 3);
  const old = captureDocument(a),
    remove = captureDocument(b);
  applyBlocks(
    b,
    remove,
    remove.blocks.filter((x) => x.id !== 'first'),
  );
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  applyBlocks(a, old, edit(old.blocks, 'changed'));
  merge(a, b);
  assert.equal(
    readBlocks(a).some((x) => x.id === 'first'),
    false,
  );
});
