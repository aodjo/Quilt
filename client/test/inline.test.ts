/**
 * inline.test - Unit tests for the editor's pure inline model.
 *
 * Covers `contentToText`, `splitContentAt`, `mergeContent` and `isSameStyles`
 * from `src/lib/editor/inline.ts`.
 *
 * The split/merge invariant swept here is the contract the mention-offset
 * refactor had to preserve: splitting content anywhere and re-reading both
 * halves must reproduce the original text. Mention *widths* are the separate
 * concern of mention-offsets.test.ts, which pins them against the renderers.
 *
 * These tests touch no filesystem and no globals, so there is nothing to clean
 * up between runs.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  contentToText,
  inlineCodeRuns,
  splitContentAt,
  mergeContent,
  isSameStyles,
} from '../src/lib/editor/inline.ts';
import type { InlineContent } from '../src/lib/editor/types.ts';
import { txt, typed, pageMention, userMention } from './helpers.ts';

// ── contentToText ──

describe('contentToText', () => {
  test('returns empty string for empty content', () => {
    assert.equal(contentToText([]), '');
  });

  test('concatenates runs with no separator', () => {
    assert.equal(contentToText([txt('foo'), txt('bar'), txt('baz')]), 'foobarbaz');
  });

  test('ignores styles entirely', () => {
    const styled = [txt('a', { bold: true }), txt('b', { code: true, link: 'https://x' })];
    assert.equal(contentToText(styled), 'ab');
  });

  test('measures each mention type exactly as it is rendered', () => {
    // User mention chips paint their '@'; page mention chips do not. The model
    // has to match, because every offset it is handed came from the DOM.
    assert.equal(contentToText([userMention('u1', 'ada')]), '@ada');
    assert.equal(contentToText([pageMention('p1', 'Home')]), 'Home');
  });

  test('preserves unicode, emoji and combining marks verbatim', () => {
    const s = 'héllo 世界 👋🏽 café';
    assert.equal(contentToText([txt(s)]), s);
  });

  test('preserves newlines inside a run', () => {
    assert.equal(contentToText([txt('a\nb')]), 'a\nb');
  });
});

// ── splitContentAt: the invariant sweep ──

/** Named contents swept at every offset. */
const SWEEP_CASES: Array<{ name: string; content: InlineContent[] }> = [
  { name: 'empty content', content: [] },
  { name: 'single plain run', content: [txt('hello world')] },
  {
    name: 'three adjacent styled runs',
    content: [txt('bold', { bold: true }), txt('plain'), txt('code', { code: true })],
  },
  {
    name: 'page mention in the middle',
    content: [txt('ab'), pageMention('p1', 'Home'), txt('cd')],
  },
  {
    name: 'user mention in the middle',
    content: [txt('ab'), userMention('u1', 'ada'), txt('cd')],
  },
  { name: 'leading mention', content: [pageMention('p1', 'Home'), txt('tail')] },
  { name: 'trailing mention', content: [txt('head'), userMention('u1', 'ada')] },
  {
    name: 'two adjacent mentions',
    content: [pageMention('p1', 'Home'), userMention('u1', 'ada')],
  },
  { name: 'latex run beside plain text', content: [txt('x='), txt('a^2', { latex: true })] },
  { name: 'emoji with surrogate pairs', content: [txt('a👋b🏽c')] },
  { name: 'run containing a newline', content: [txt('one\ntwo')] },
  { name: 'empty text run beside a real one', content: [txt(''), txt('real')] },
];

describe('splitContentAt invariants (every offset)', () => {
  for (const { name, content } of SWEEP_CASES) {
    const full = contentToText(content);

    test(`${name}: before+after text equals the original at every offset`, () => {
      for (let offset = 0; offset <= full.length; offset++) {
        const [before, after] = splitContentAt(content, offset);
        assert.equal(
          contentToText(before) + contentToText(after),
          full,
          `text lost or duplicated at offset ${offset} of ${full.length}`,
        );
      }
    });

    test(`${name}: mergeContent(before, after) restores the original text at every offset`, () => {
      for (let offset = 0; offset <= full.length; offset++) {
        const [before, after] = splitContentAt(content, offset);
        assert.equal(
          contentToText(mergeContent(before, after)),
          full,
          `split/merge round trip broken at offset ${offset} of ${full.length}`,
        );
      }
    });

    test(`${name}: no mention is duplicated or dropped at any offset`, () => {
      const mentionIds = content.filter((c) => c.type === 'mention').map((c) => c.id);
      for (let offset = 0; offset <= full.length; offset++) {
        const [before, after] = splitContentAt(content, offset);
        const seen = [...before, ...after].filter((c) => c.type === 'mention').map((c) => c.id);
        assert.deepEqual(seen, mentionIds, `mention set changed at offset ${offset}`);
      }
    });
  }
});

// ── splitContentAt: specific placements ──

describe('splitContentAt placement', () => {
  test('offset 0 puts everything after', () => {
    const content = [txt('hello')];
    assert.deepEqual(splitContentAt(content, 0), [[], content]);
  });

  test('offset at end puts everything before', () => {
    const content = [txt('hello')];
    assert.deepEqual(splitContentAt(content, 5), [content, []]);
  });

  test('splitting mid-run preserves the run styles on both halves', () => {
    const [before, after] = splitContentAt([txt('hello', { bold: true, link: 'https://x' })], 2);
    assert.deepEqual(before, [txt('he', { bold: true, link: 'https://x' })]);
    assert.deepEqual(after, [txt('llo', { bold: true, link: 'https://x' })]);
  });

  test('does not emit empty text runs on either side', () => {
    const [before, after] = splitContentAt([txt('abc')], 0);
    assert.equal(before.length, 0);
    assert.equal(after.length, 1);
  });

  test('a mention overlapping the split point is never cut - it goes to before', () => {
    // A page mention measures its bare name, so 'Home' is 4 characters and
    // offsets 1..3 land inside it; offset 4 is its trailing edge.
    const pageContent = [pageMention('p1', 'Home')];
    for (let offset = 1; offset <= 4; offset++) {
      const [before, after] = splitContentAt(pageContent, offset);
      assert.deepEqual(
        before,
        pageContent,
        `offset ${offset} should keep the mention whole in before`,
      );
      assert.deepEqual(after, []);
    }

    // A user mention measures '@ada', so it is 4 characters for the same reason
    // its chip paints 4.
    const userContent = [userMention('u1', 'ada')];
    for (let offset = 1; offset <= 4; offset++) {
      const [before, after] = splitContentAt(userContent, offset);
      assert.deepEqual(
        before,
        userContent,
        `offset ${offset} should keep the mention whole in before`,
      );
      assert.deepEqual(after, []);
    }
  });

  test('offset past the end puts everything before (documents out-of-range behavior)', () => {
    const content = [txt('abc'), userMention('u1', 'ada')];
    assert.deepEqual(splitContentAt(content, 999), [content, []]);
  });

  test('negative offset puts everything after (documents out-of-range behavior)', () => {
    const content = [txt('abc')];
    assert.deepEqual(splitContentAt(content, -1), [[], content]);
  });

  test('splits an emoji surrogate pair mid-codepoint (documents current UTF-16 behavior)', () => {
    // '👋' is two UTF-16 code units, so offset 1 lands inside it.
    const [before, after] = splitContentAt([txt('👋')], 1);
    assert.equal(contentToText(before).length, 1);
    assert.equal(contentToText(after).length, 1);
    // Concatenation still restores the emoji, which is why the sweep above passes.
    assert.equal(contentToText(before) + contentToText(after), '👋');
  });
});

// ── isSameStyles ──

describe('isSameStyles', () => {
  test('undefined equals undefined and equals empty object', () => {
    assert.equal(isSameStyles(undefined, undefined), true);
    assert.equal(isSameStyles(undefined, {}), true);
    assert.equal(isSameStyles({}, undefined), true);
  });

  test('explicit false equals absent (disk shape vs typing shape)', () => {
    assert.equal(isSameStyles({ bold: false }, {}), true);
    assert.equal(
      isSameStyles(
        { bold: false, italic: false, code: false, underline: false, strikethrough: false },
        {},
      ),
      true,
    );
  });

  test('explicit true does not equal absent', () => {
    assert.equal(isSameStyles({ bold: true }, {}), false);
    assert.equal(isSameStyles({}, { italic: true }), false);
  });

  test('extra falsey keys on one side do not matter', () => {
    assert.equal(isSameStyles({ bold: true }, { bold: true, italic: false }), true);
  });

  test('key order does not matter', () => {
    assert.equal(isSameStyles({ bold: true, italic: true }, { italic: true, bold: true }), true);
  });

  test('differing string style values are not equal', () => {
    assert.equal(isSameStyles({ textColor: 'red' }, { textColor: 'blue' }), false);
    assert.equal(isSameStyles({ link: 'https://a' }, { link: 'https://b' }), false);
  });

  test('matching string style values are equal', () => {
    assert.equal(isSameStyles({ link: 'https://a' }, { link: 'https://a' }), true);
  });

  test('empty string collapses to "not applied"', () => {
    assert.equal(isSameStyles({ textColor: '' }, {}), true);
    assert.equal(isSameStyles({ link: '' }, { link: undefined }), true);
  });

  test('null collapses to "not applied"', () => {
    assert.equal(isSameStyles({ bold: null as unknown as boolean }, {}), true);
  });
});

// ── mergeContent ──

describe('mergeContent', () => {
  test('adjacent runs with equal styles collapse into one', () => {
    const merged = mergeContent([txt('foo', { bold: true })], [txt('bar', { bold: true })]);
    assert.equal(merged.length, 1);
    assert.equal(contentToText(merged), 'foobar');
  });

  test('adjacent runs with different styles stay separate', () => {
    const merged = mergeContent([txt('foo', { bold: true })], [txt('bar', { italic: true })]);
    assert.equal(merged.length, 2);
    assert.equal(contentToText(merged), 'foobar');
  });

  test('a run loaded from disk merges with a run created while typing', () => {
    // This is the fix that just landed: normalizeContent writes explicit `false`
    // flags, the editor omits them. Before the canonicalization these two never
    // merged and the content array fragmented on every session.
    const fromDisk = [txt('saved')];
    const fromTyping = [typed('typed')];
    const merged = mergeContent(fromDisk, fromTyping);
    assert.equal(merged.length, 1, 'disk-shaped and typing-shaped runs must merge');
    assert.equal(contentToText(merged), 'savedtyped');
    // The surviving run keeps the left-hand run's styles object.
    assert.deepEqual((merged[0] as { styles: unknown }).styles, txt('').styles);
  });

  test('a run created while typing merges with a run loaded from disk', () => {
    const merged = mergeContent([typed('typed')], [txt('saved')]);
    assert.equal(merged.length, 1);
    assert.equal(contentToText(merged), 'typedsaved');
    assert.deepEqual((merged[0] as { styles: unknown }).styles, {});
  });

  test('a styled disk run merges with the same style typed', () => {
    const merged = mergeContent([txt('a', { bold: true })], [typed('b', { bold: true })]);
    assert.equal(merged.length, 1);
    assert.equal(contentToText(merged), 'ab');
  });

  test('a styled disk run does not merge with a differently styled typed run', () => {
    const merged = mergeContent([txt('a', { bold: true })], [typed('b', { italic: true })]);
    assert.equal(merged.length, 2);
  });

  test('text never merges into a mention at the seam', () => {
    const merged = mergeContent([txt('a')], [pageMention('p1', 'Home')]);
    assert.equal(merged.length, 2);
    assert.equal(contentToText(merged), 'aHome');
  });

  test('a mention never absorbs the following text', () => {
    const merged = mergeContent([userMention('u1', 'ada')], [txt('b')]);
    assert.equal(merged.length, 2);
    assert.equal(contentToText(merged), '@adab');
  });

  test('two mentions stay separate', () => {
    const merged = mergeContent([pageMention('p1', 'A')], [pageMention('p2', 'B')]);
    assert.equal(merged.length, 2);
  });

  test('only the seam is coalesced - equal-styled runs inside a side are left alone', () => {
    // Documents current behavior: mergeContent is a seam operation, not a
    // whole-array normalizer.
    const merged = mergeContent([txt('a'), txt('b')], [txt('c')]);
    assert.equal(merged.length, 2);
    assert.equal(contentToText(merged), 'abc');
  });

  test('merging with an empty left side returns the right side by reference', () => {
    // Pinned deliberately: the result is NOT a fresh array, so a caller that
    // mutates it mutates the input. The storage refactor must keep or knowingly
    // change this.
    const right = [txt('b')];
    assert.equal(mergeContent([], right), right);
  });

  test('merging with an empty right side returns the left side by reference', () => {
    const left = [txt('a')];
    assert.equal(mergeContent(left, []), left);
  });

  test('merging two empty sides yields an empty array', () => {
    assert.deepEqual(mergeContent([], []), []);
  });

  test('does not mutate either input array', () => {
    const left = [txt('a')];
    const right = [txt('b')];
    const leftSnapshot = JSON.stringify(left);
    const rightSnapshot = JSON.stringify(right);
    mergeContent(left, right);
    assert.equal(JSON.stringify(left), leftSnapshot);
    assert.equal(JSON.stringify(right), rightSnapshot);
  });

  test('link styles gate the merge', () => {
    const same = mergeContent([txt('a', { link: 'https://x' })], [txt('b', { link: 'https://x' })]);
    assert.equal(same.length, 1);
    const diff = mergeContent([txt('a', { link: 'https://x' })], [txt('b', { link: 'https://y' })]);
    assert.equal(diff.length, 2);
  });
});

describe('inlineCodeRuns', () => {
  test('converts single backtick pairs without losing surrounding text', () => {
    assert.deepEqual(inlineCodeRuns('값은 `sda` + `가 나`!'), [
      { type: 'text', text: '값은 ', styles: {} },
      { type: 'text', text: 'sda', styles: { code: true } },
      { type: 'text', text: ' + ', styles: {} },
      { type: 'text', text: '가 나', styles: { code: true } },
      { type: 'text', text: '!', styles: {} },
    ]);
  });

  test('leaves unmatched delimiters, blank spans, escapes and fences alone', () => {
    for (const text of ['`sda', '``', '` `', '\\`sda`', '``sda``', '```sda```', '`a\nb`']) {
      assert.deepEqual(inlineCodeRuns(text), [{ type: 'text', text, styles: {} }]);
    }
    assert.deepEqual(inlineCodeRuns(''), []);
  });

  test('only formats the span closed by the current input', () => {
    const before = '`untouched` `new';
    assert.deepEqual(inlineCodeRuns(before + '`', before.length), [
      { type: 'text', text: '`untouched` ', styles: {} },
      { type: 'text', text: 'new', styles: { code: true } },
    ]);
  });
});
