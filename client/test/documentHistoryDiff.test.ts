import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareDocumentVersions } from '../src/lib/editor/documentHistoryDiff.ts';
import { contentToText } from '../src/lib/editor/inline.ts';
import { parseContent } from '../src/lib/editor/serialization.ts';
import type { Block } from '../src/lib/editor/block-types.ts';
import { blk, pageMention, txt } from './helpers.ts';

const paragraph = (id: string, text: string, children: Block[] = []) =>
  blk(id, 'paragraph', { content: [txt(text)], children });

test('keeps after order and shows removed subtrees once, near a surviving sibling', () => {
  const before = [
    paragraph('gone', 'Removed parent', [
      paragraph('nested-gone', 'Removed child'),
      paragraph('now-root', 'Moved out of removed parent'),
    ]),
    paragraph('keep', 'Kept'),
    paragraph('retained-parent', 'Parent', [
      paragraph('nested-removed', 'Removed before kept child'),
      paragraph('nested-kept', 'Kept child'),
    ]),
    paragraph('tail-gone', 'Removed at end'),
  ];
  const after = [
    paragraph('keep', 'Kept'),
    paragraph('now-root', 'Moved out of removed parent'),
    paragraph('retained-parent', 'Parent', [
      paragraph('nested-new', 'New first child'),
      paragraph('nested-kept', 'Kept child'),
    ]),
    paragraph('new', 'New at end'),
  ];
  const previousBytes = JSON.stringify(before);
  const currentBytes = JSON.stringify(after);
  const { blocks, changes } = compareDocumentVersions(before, after);
  assert.deepEqual(blocks.map((block) => block.id), [
    'gone', 'keep', 'now-root', 'retained-parent', 'new', 'tail-gone',
  ]);
  assert.deepEqual(blocks[0].children.map((block) => block.id), ['nested-gone']);
  assert.deepEqual(blocks[3].children.map((block) => block.id), ['nested-new', 'nested-removed', 'nested-kept']);
  assert.deepEqual(Object.fromEntries([...changes].sort()), {
    gone: { kind: 'removed' },
    'nested-gone': { kind: 'removed' },
    'nested-new': { kind: 'added' },
    'nested-removed': { kind: 'removed' },
    new: { kind: 'added' },
    'now-root': { kind: 'moved' },
    'tail-gone': { kind: 'removed' },
  });
  assert.equal(JSON.stringify(before), previousBytes);
  assert.equal(JSON.stringify(after), currentBytes);
});

test('reports minimal sibling reorder and edited reparent without duplicate cards or inherited moves', () => {
  const child = paragraph('child', 'Unchanged descendant');
  const before = [
    paragraph('leading', 'Moved to end'),
    paragraph('first', 'First', [paragraph('reparented', 'Initial', [child])]),
    paragraph('second', 'Second'),
  ];
  const after = [
    paragraph('first', 'First'),
    paragraph('second', 'Second', [paragraph('reparented', 'Updated', [child])]),
    paragraph('leading', 'Moved to end'),
  ];
  const { blocks, changes } = compareDocumentVersions(before, after);
  assert.deepEqual([...changes.keys()], ['reparented', 'leading']);
  assert.deepEqual(changes.get('leading'), { kind: 'moved' });
  const reparented = changes.get('reparented');
  assert.equal(reparented?.kind, 'edited');
  assert.equal(reparented.moved, true);
  assert.equal(blocks[0].children.length, 0);
  assert.equal(blocks[1].children[0].id, 'reparented');
  assert.equal(blocks[1].children[0].children[0].id, 'child');
});

test('preserves the original ordinal of removed numbered rows across retained items', () => {
  const numbered = (id: string) => blk(id, 'numberedListItem', { content: [txt(id)] });
  const kept = numbered('retained');
  const after = [kept];
  const before = [numbered('first'), kept, numbered('third'), paragraph('break', ''), numbered('new-list')];
  const { changes } = compareDocumentVersions(before, after);
  assert.deepEqual(changes.get('first'), { kind: 'removed', ordinal: 1 });
  assert.deepEqual(changes.get('third'), { kind: 'removed', ordinal: 3 });
  assert.deepEqual(changes.get('new-list'), { kind: 'removed', ordinal: 1 });
  assert.equal(changes.has('retained'), false);
});

test('compares inline insertions and deletions, style transitions and grapheme clusters', () => {
  const mention = pageMention('page-123', '페이지');
  const before = blk('text', 'paragraph', {
    content: [txt('한글 👩‍👧. '), mention, txt(' 오래 '), txt('강조'), txt('!')],
  });
  const after = blk('text', 'paragraph', {
    content: [txt('한글 👩‍👦. '), mention, txt(' 새롭게 '), txt('강조', { bold: true }), txt('!')],
  });
  const change = compareDocumentVersions([before], [after]).changes.get('text');
  assert.equal(change?.kind, 'edited');
  const inline = change.inline!;
  assert.equal(contentToText(inline.filter(({ kind }) => kind !== 'added').flatMap(({ content }) => content)), contentToText(before.content));
  assert.equal(contentToText(inline.filter(({ kind }) => kind !== 'removed').flatMap(({ content }) => content)), contentToText(after.content));
  assert.equal(inline.find(({ kind }) => kind === 'removed')?.content[0].type, 'text');
  assert.ok(inline.some(({ kind, content }) => kind === 'removed' && contentToText(content) === '👩‍👧'));
  assert.ok(inline.some(({ kind, content }) => kind === 'added' && contentToText(content) === '👩‍👦'));
  assert.ok(inline.some(({ kind, content }) => kind === 'unchanged' && content.some((item) => item.type === 'mention' && item.id === mention.id)));
  assert.ok(inline.some(({ kind, content }) => kind === 'added' && content.some((item) => item.type === 'text' && item.styles.bold && item.text === '강조')));
});

test('treats formulas atomically and ignores adjacent runs or explicit disabled styling', () => {
  const before = blk('style', 'paragraph', {
    content: [txt('pre', { italic: true }), txt('fix', { italic: true }), txt('x^2 + y^2', { latex: true })],
  });
  const after = blk('style', 'paragraph', {
    content: [
      { type: 'text', text: 'prefix', styles: { italic: true } },
      txt('x^2 + z^2', { latex: true }),
    ],
  });
  const change = compareDocumentVersions([before], [after]).changes.get('style');
  assert.equal(change?.kind, 'edited');
  assert.deepEqual(change.inline?.map(({ kind, content }) => [kind, contentToText(content)]), [
    ['unchanged', 'prefix'], ['removed', 'x^2 + y^2'], ['added', 'x^2 + z^2'],
  ]);
});

test('treats edits to block props and type as structural changes', () => {
  const before = [blk('check', 'checkListItem', { props: { checked: false }, content: [txt('Task')] })];
  const after = [blk('check', 'checkListItem', { props: { checked: true }, content: [txt('Task')] })];
  assert.deepEqual(compareDocumentVersions(before, after).changes.get('check'), { kind: 'edited' });
  assert.deepEqual(compareDocumentVersions(after, [paragraph('check', 'Task')]).changes.get('check'), { kind: 'edited' });
  assert.deepEqual(compareDocumentVersions([paragraph('distinct-old', 'Same content')], [paragraph('distinct-new', 'Same content')]).changes,
    new Map([['distinct-old', { kind: 'removed' }], ['distinct-new', { kind: 'added' }]]));
});

test('matches generated legacy IDs within neighboring matched blocks and parent scopes', () => {
  const before = parseContent('첫 문단\n기존 문장\n공통 문장\n마지막 문단');
  const after = parseContent('새로 추가된 문단\n첫 문단\n수정한 문장\n공통 문장\n마지막 문단');
  assert.notEqual(before[0].id, after[1].id);
  const { blocks, changes } = compareDocumentVersions(before, after);
  assert.deepEqual(blocks.map((block) => block.id), after.map((block) => block.id));
  assert.deepEqual([...changes].map(([id, change]) => [id, change.kind]), [
    [after[0].id, 'added'], [after[2].id, 'edited'],
  ]);

  const oldChild = parseContent('same line\nappendix before')[0];
  const newChild = parseContent('same line\nappendix after')[0];
  const scoped = compareDocumentVersions(
    [paragraph('one', 'One', [oldChild]), paragraph('two', 'Two')],
    [paragraph('one', 'One'), paragraph('two', 'Two', [newChild])],
  );
  assert.deepEqual(scoped.changes.get(oldChild.id), { kind: 'removed' });
  assert.deepEqual(scoped.changes.get(newChild.id), { kind: 'added' });
});

test('handles a large multi-edit paragraph and highly divergent text', () => {
  const stable = '한글 문장입니다. '.repeat(3000);
  const previous = paragraph('long', 'A' + stable + 'B');
  const current = paragraph('long', 'C' + stable + 'D');
  const change = compareDocumentVersions([previous], [current]).changes.get('long');
  assert.equal(change?.kind, 'edited');
  assert.deepEqual(change.inline?.map(({ kind, content }) => [kind, contentToText(content)]), [
    ['removed', 'A'], ['added', 'C'], ['unchanged', stable], ['removed', 'B'], ['added', 'D'],
  ]);
  const divergent = compareDocumentVersions(
    [paragraph('long', 'x'.repeat(40_000))],
    [paragraph('long', 'y'.repeat(40_000))],
  ).changes.get('long');
  assert.equal(divergent?.kind, 'edited');
  assert.deepEqual(divergent.inline?.map(({ kind, content }) => [kind, contentToText(content).length]), [
    ['removed', 40_000], ['added', 40_000],
  ]);
  const huge = '😀'.repeat(300_000);
  const multiMegabyte = compareDocumentVersions(
    [blk('long', 'paragraph', { content: [txt('same title', { bold: true }), txt(huge)] })],
    [blk('long', 'paragraph', { content: [txt('same title', { bold: true }), txt(huge + '!')] })],
  ).changes.get('long');
  assert.equal(multiMegabyte?.kind, 'edited');
  assert.deepEqual(multiMegabyte.inline?.map(({ kind, content }) => [kind, contentToText(content).length]), [
    ['unchanged', 10], ['removed', huge.length], ['added', huge.length + 1],
  ]);
});
