import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blk, txt, pageMention } from './helpers.ts';
import { convertBlock, toggleRangeStyle } from '../src/lib/editor/blockCommands.ts';

test('formatting a visible range preserves hidden children, mentions, links and surrounding text', () => {
  const hidden = blk('hidden', 'paragraph', { content: [txt('hidden')] });
  const mention = pageMention('page', 'Page');
  const a = blk('a', 'toggle', { content: [txt('AB'), mention], children: [hidden] });
  const b = blk('b', 'paragraph', { content: [txt('CD', { link: 'https://example.com', italic: true })] });
  const code = blk('code', 'codeBlock', { content: [txt('code')] });
  const next = toggleRangeStyle([a, code, b], ['a', 'code', 'b'], 'bold', 1, 1);
  assert.deepEqual(next[0].content, [txt('A'), txt('B', { bold: true }), mention]);
  assert.equal(next[0].children[0], hidden);
  assert.equal(next[1], code);
  assert.deepEqual(next[2].content, [txt('C', { link: 'https://example.com', italic: true, bold: true }),
    txt('D', { link: 'https://example.com', italic: true })]);
  assert.deepEqual(toggleRangeStyle(next, ['a', 'code', 'b'], 'bold', 1, 1), [a, code, b]);
});

test('mixed style selection applies uniformly before removing, including selected descendants', () => {
  const child = blk('b', 'paragraph', { content: [txt('nested')] });
  const roots = [blk('a', 'toggle', { content: [txt('parent', { bold: true })], children: [child] })];
  const next = toggleRangeStyle(roots, ['a', 'b'], 'bold');
  assert.deepEqual(next[0].children[0].content, [txt('nested', { bold: true })]);
  const cleared = toggleRangeStyle(next, ['a', 'b'], 'bold');
  assert.deepEqual(cleared[0].children[0].content, [txt('nested')]);
  assert.deepEqual(cleared[0].content, [txt('parent')]);
});

test('conversion preserves children and normalizes code in the same edit', () => {
  const source = blk('a', 'heading', { props: { level: 2 }, content: [txt('a', { bold: true }), txt('b')],
    children: [blk('b', 'paragraph')] });
  const code = convertBlock(source, { type: 'codeBlock' });
  assert.equal(code.props.level, undefined);
  assert.deepEqual(code.content, [{ type: 'text', text: 'ab', styles: {} }]);
  assert.equal(code.children, source.children);
  const linked = blk('link', 'linkedDatabase');
  assert.equal(convertBlock(linked, { type: 'paragraph' }), linked);
});
