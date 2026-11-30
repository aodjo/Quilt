/**
 * utils.test - Unit tests for block helpers.
 *
 * Covers `generateId`, `createBlock`, `deepClone`, `flattenBlocks`,
 * `findBlockIndex` and `isContentEmpty` from `src/lib/editor/utils.ts`.
 *
 * Nothing here touches the filesystem or module state beyond the id counter,
 * which is monotonic by design, so runs are independent.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createBlock,
  deepClone,
  findBlockIndex,
  flattenBlocks,
  generateId,
  isContentEmpty,
} from '../src/lib/editor/utils.ts';
import { blk, txt, pageMention, userMention } from './helpers.ts';

// ── generateId ──

describe('generateId', () => {
  test('produces a non-empty string', () => {
    assert.equal(typeof generateId(), 'string');
    assert.ok(generateId().length > 0);
  });

  test('produces unique ids across a tight loop', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 10000; i++) ids.add(generateId());
    assert.equal(ids.size, 10000);
  });

  test('uses the timestamp-counter-random shape', () => {
    assert.match(generateId(), /^[0-9a-z]+-[0-9a-z]+-[0-9a-z]{1,4}$/);
  });
});

// ── createBlock ──

describe('createBlock', () => {
  test('defaults to a paragraph with default props and no content', () => {
    const b = createBlock();
    assert.equal(b.type, 'paragraph');
    assert.deepEqual(b.props, {
      textColor: 'default',
      backgroundColor: 'default',
      textAlignment: 'left',
    });
    assert.deepEqual(b.content, []);
    assert.deepEqual(b.children, []);
  });

  test('honours the requested type', () => {
    assert.equal(createBlock('codeBlock').type, 'codeBlock');
  });

  test('merges partial props over the defaults', () => {
    const b = createBlock('heading', { props: { level: 2, textColor: 'red' } });
    assert.equal(b.props.level, 2);
    assert.equal(b.props.textColor, 'red');
    assert.equal(b.props.backgroundColor, 'default', 'unspecified defaults must survive');
    assert.equal(b.props.textAlignment, 'left');
  });

  test('accepts content and children', () => {
    const child = createBlock();
    const b = createBlock('quote', { content: [txt('hi')], children: [child] });
    assert.deepEqual(b.content, [txt('hi')]);
    assert.deepEqual(b.children, [child]);
  });

  test('gives every block a distinct id', () => {
    const ids = new Set(Array.from({ length: 500 }, () => createBlock().id));
    assert.equal(ids.size, 500);
  });

  test('does not share the default content array between blocks', () => {
    const a = createBlock();
    const b = createBlock();
    a.content.push(txt('mutated'));
    assert.deepEqual(b.content, [], 'blocks must not alias a shared empty array');
  });
});

// ── deepClone ──

describe('deepClone', () => {
  test('produces an independent copy', () => {
    const original = [
      blk('b1', 'paragraph', {
        content: [txt('a', { bold: true }), pageMention('p1', 'Home')],
        children: [blk('b2', 'paragraph', { content: [txt('child')] })],
      }),
    ];
    const copy = deepClone(original);
    assert.deepEqual(copy, original);
    assert.notEqual(copy, original);
    assert.notEqual(copy[0].content, original[0].content);
    assert.notEqual(copy[0].children[0], original[0].children[0]);
  });

  test('mutating the clone leaves the original untouched', () => {
    const original = [blk('b1', 'paragraph', { content: [txt('a')] })];
    const copy = deepClone(original);
    copy[0].content = [txt('changed')];
    copy[0].props.textColor = 'red';
    assert.equal(original[0].content[0].type === 'text' && original[0].content[0].text, 'a');
    assert.equal(original[0].props.textColor, 'default');
  });

  test('drops undefined properties (documents the JSON round-trip limitation)', () => {
    const copy = deepClone({ a: 1, b: undefined });
    assert.deepEqual(copy, { a: 1 });
    assert.ok(!('b' in copy));
  });

  test('preserves unicode and emoji', () => {
    const original = [blk('b1', 'paragraph', { content: [txt('世界 👋🏽 café')] })];
    assert.deepEqual(deepClone(original), original);
  });
});

// ── flattenBlocks ──

describe('flattenBlocks', () => {
  test('returns an empty array for no blocks', () => {
    assert.deepEqual(flattenBlocks([]), []);
  });

  test('returns flat blocks unchanged', () => {
    const blocks = [blk('a', 'paragraph'), blk('b', 'paragraph')];
    assert.deepEqual(
      flattenBlocks(blocks).map((b) => b.id),
      ['a', 'b'],
    );
  });

  test('emits parents before their children in document order', () => {
    const tree = [
      blk('a', 'bulletListItem', {
        children: [
          blk('a1', 'bulletListItem', { children: [blk('a1x', 'bulletListItem')] }),
          blk('a2', 'bulletListItem'),
        ],
      }),
      blk('b', 'paragraph'),
    ];
    assert.deepEqual(
      flattenBlocks(tree).map((b) => b.id),
      ['a', 'a1', 'a1x', 'a2', 'b'],
    );
  });

  test('returns the same block objects, not copies', () => {
    const child = blk('c', 'paragraph');
    const tree = [blk('p', 'paragraph', { children: [child] })];
    assert.equal(flattenBlocks(tree)[1], child);
  });

  test('does not mutate the input tree', () => {
    const tree = [blk('p', 'paragraph', { children: [blk('c', 'paragraph')] })];
    const snapshot = JSON.stringify(tree);
    flattenBlocks(tree);
    assert.equal(JSON.stringify(tree), snapshot);
  });
});

// ── findBlockIndex ──

describe('findBlockIndex', () => {
  const blocks = [blk('a', 'paragraph'), blk('b', 'paragraph'), blk('c', 'paragraph')];

  test('finds a block by id', () => {
    assert.equal(findBlockIndex(blocks, 'b'), 1);
  });

  test('returns -1 for a missing id', () => {
    assert.equal(findBlockIndex(blocks, 'nope'), -1);
  });

  test('returns -1 for an empty list', () => {
    assert.equal(findBlockIndex([], 'a'), -1);
  });

  test('only searches the top level, not children', () => {
    const tree = [blk('p', 'paragraph', { children: [blk('deep', 'paragraph')] })];
    assert.equal(findBlockIndex(tree, 'deep'), -1);
  });
});

// ── isContentEmpty ──

describe('isContentEmpty', () => {
  test('an empty array is empty', () => {
    assert.equal(isContentEmpty([]), true);
  });

  test('a single empty text run is empty', () => {
    assert.equal(isContentEmpty([txt('')]), true);
  });

  test('several empty text runs are empty', () => {
    assert.equal(isContentEmpty([txt(''), txt(''), txt('')]), true);
  });

  test('any non-empty text makes it non-empty', () => {
    assert.equal(isContentEmpty([txt('a')]), false);
    assert.equal(isContentEmpty([txt(''), txt('a')]), false);
  });

  test('whitespace counts as content', () => {
    assert.equal(isContentEmpty([txt(' ')]), false);
    assert.equal(isContentEmpty([txt('\n')]), false);
  });

  test('DOC-MISMATCH a mention-only block is reported as EMPTY', () => {
    // utils.ts:110 says "mentions are considered non-empty" but the predicate
    // `c.type === 'mention' || c.text === ''` makes a mention satisfy the
    // emptiness test. A block holding only a page link therefore reads as empty.
    // Pinned as current behavior because the function has no callers today; a
    // caller added during the refactor would inherit the contradiction.
    assert.equal(isContentEmpty([pageMention('p1', 'Home')]), true);
    assert.equal(isContentEmpty([userMention('u1', 'ada')]), true);
    assert.equal(isContentEmpty([txt(''), pageMention('p1', 'Home')]), true);
  });

  test('a mention beside real text is non-empty', () => {
    assert.equal(isContentEmpty([pageMention('p1', 'Home'), txt('a')]), false);
  });
});
