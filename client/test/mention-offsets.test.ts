/**
 * mention-offsets.test - The model must measure a mention exactly as it is painted.
 *
 * Every offset in this editor originates in the DOM, as `Range.toString().length`.
 * So `contentToText` and `splitContentAt` are only correct while the number of
 * characters they attribute to a run equals the number of characters the
 * renderers put on screen for that run.
 *
 * Page mentions render as a bare chip with no leading '@'; user mentions keep
 * theirs. Both renderers now take that string from `mentionText`
 * (inline.ts), and so does the model:
 *   - InlineContent.tsx:56
 *   - EditableContent.tsx:334 (renderContentToDOM)
 *
 * This file previously pinned the defect: the model counted the '@' for page
 * mentions too, so a page mention named 'Home' was 5 characters in the model and
 * 4 on screen, and every conversion drifted by one character per preceding page
 * mention. The tests below now assert the fixed relationship - zero drift - and
 * `renderedText` (helpers.ts) remains an independent transcription of the two
 * renderers, so it fails loudly if the view and the model ever part ways again.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { contentToText, mentionText, splitContentAt } from '../src/lib/editor/inline.ts';
import type { InlineContent } from '../src/lib/editor/types.ts';
import { txt, pageMention, userMention, renderedText } from './helpers.ts';

// ── mentionText: the single source of truth ──

describe('mentionText', () => {
  test('a page mention is its bare name', () => {
    assert.equal(mentionText(pageMention('p1', 'Home')), 'Home');
  });

  test('a user mention keeps its "@"', () => {
    assert.equal(mentionText(userMention('u1', 'ada')), '@ada');
  });

  test('an empty name yields the empty string for pages and a lone "@" for users', () => {
    assert.equal(mentionText(pageMention('p1', '')), '');
    assert.equal(mentionText(userMention('u1', '')), '@');
  });

  test('a name that already starts with "@" is not stripped or doubled', () => {
    // The name is display text, never re-parsed, so it is passed through as-is.
    assert.equal(mentionText(pageMention('p1', '@weird')), '@weird');
    assert.equal(mentionText(userMention('u1', '@weird')), '@@weird');
  });
});

// ── Measured length vs rendered length ──

describe('mention length: model vs renderer', () => {
  test('user mention: model length matches what the renderer paints', () => {
    const content = [txt('a'), userMention('u1', 'ada'), txt('b')];
    assert.equal(contentToText(content), 'a@adab');
    assert.equal(renderedText(content), 'a@adab');
    assert.equal(contentToText(content).length, renderedText(content).length);
  });

  test('page mention: model length matches what the renderer paints', () => {
    const content = [txt('a'), pageMention('p1', 'Home')];
    assert.equal(renderedText(content), 'aHome', 'the DOM shows no "@" for a page mention');
    assert.equal(contentToText(content), 'aHome', 'so the model must not count one either');
    assert.equal(contentToText(content).length - renderedText(content).length, 0);
  });

  test('no drift accumulates however many page mentions precede', () => {
    const content = [
      pageMention('p1', 'Alpha'),
      txt('-'),
      pageMention('p2', 'Beta'),
      txt('-'),
      pageMention('p3', 'Gamma'),
    ];
    assert.equal(renderedText(content), 'Alpha-Beta-Gamma');
    assert.equal(contentToText(content), 'Alpha-Beta-Gamma');
    assert.equal(
      contentToText(content).length - renderedText(content).length,
      0,
      'three page mentions must still produce zero characters of drift',
    );
  });

  test('a mixed run of page and user mentions has no drift', () => {
    const content = [
      pageMention('p1', 'Home'),
      userMention('u1', 'ada'),
      pageMention('p2', 'Docs'),
    ];
    assert.equal(renderedText(content), 'Home@adaDocs');
    assert.equal(contentToText(content), 'Home@adaDocs');
    assert.equal(contentToText(content).length - renderedText(content).length, 0);
  });

  test('an empty-named page mention costs zero model characters', () => {
    const content = [pageMention('p1', '')];
    assert.equal(renderedText(content), '');
    assert.equal(contentToText(content), '');
  });

  test('an empty-named user mention still costs the one "@" it paints', () => {
    const content = [userMention('u1', '')];
    assert.equal(renderedText(content), '@');
    assert.equal(contentToText(content), '@');
  });
});

// ── The guard: model text is renderer text, always ──

/** Contents exercising every arrangement of the two mention types. */
const AGREEMENT_CASES: Array<{ name: string; content: InlineContent[] }> = [
  { name: 'empty content', content: [] },
  { name: 'plain text only', content: [txt('no mentions here')] },
  { name: 'page mention alone', content: [pageMention('p1', 'Home')] },
  { name: 'user mention alone', content: [userMention('u1', 'ada')] },
  {
    name: 'page then user, both surrounded by text',
    content: [
      txt('see '),
      pageMention('p1', 'Home'),
      txt(' and '),
      userMention('u1', 'ada'),
      txt('!'),
    ],
  },
  {
    name: 'user then page, both surrounded by text',
    content: [
      txt('see '),
      userMention('u1', 'ada'),
      txt(' and '),
      pageMention('p1', 'Home'),
      txt('!'),
    ],
  },
  {
    name: 'adjacent page and user mentions with no text between',
    content: [pageMention('p1', 'Home'), userMention('u1', 'ada')],
  },
  {
    name: 'mentions with unicode names',
    content: [pageMention('p1', '世界 👋🏽'), txt('-'), userMention('u1', 'café')],
  },
  {
    name: 'styled text around both mention types',
    content: [
      txt('b', { bold: true }),
      pageMention('p1', 'Home'),
      txt('c', { code: true }),
      userMention('u1', 'ada'),
    ],
  },
];

describe('contentToText agrees with the renderers', () => {
  for (const { name, content } of AGREEMENT_CASES) {
    test(`${name}: the model text is character-for-character the rendered text`, () => {
      assert.equal(contentToText(content), renderedText(content));
    });
  }
});

// ── Split placement seen through a caret ──

describe('splitContentAt driven by a DOM caret offset', () => {
  test('user mention: a caret at visible offset N splits at exactly that character', () => {
    const content = [txt('ab'), userMention('u1', 'ada'), txt('cd')];
    assert.equal(renderedText(content), 'ab@adacd');
    // Caret between 'c' and 'd' is visible offset 7.
    const [before, after] = splitContentAt(content, 7);
    assert.equal(contentToText(before), 'ab@adac');
    assert.equal(contentToText(after), 'd');
  });

  test('page mention: a caret at visible offset N splits at exactly that character', () => {
    const content = [txt('ab'), pageMention('p1', 'Home'), txt('cd')];
    assert.equal(renderedText(content), 'abHomecd');
    // The user's caret sits between 'c' and 'd', which the DOM reports as
    // visible offset 7.
    const [before, after] = splitContentAt(content, 7);
    assert.equal(contentToText(before), 'abHomec');
    assert.equal(contentToText(after), 'd');
  });

  test('page mention: every caret outside the chip splits the visible text exactly', () => {
    const content = [txt('ab'), pageMention('p1', 'Home'), txt('cd')];
    const visible = renderedText(content);
    // The chip occupies visible offsets 2..6; a caret can never land inside it
    // because the chip is contentEditable=false.
    const insideChip = (offset: number) => offset > 2 && offset < 6;
    for (let offset = 0; offset <= visible.length; offset++) {
      if (insideChip(offset)) continue;
      const [before, after] = splitContentAt(content, offset);
      assert.equal(
        contentToText(before),
        visible.slice(0, offset),
        `before half at offset ${offset}`,
      );
      assert.equal(contentToText(after), visible.slice(offset), `after half at offset ${offset}`);
    }
  });

  test('pressing Enter at the visible end of a line leaves nothing after the caret', () => {
    // Visible text is 'Homeabc' (7 chars), so the caret at the very end is
    // visible offset 7 and the model must agree.
    const content = [pageMention('p1', 'Home'), txt('abc')];
    assert.equal(renderedText(content).length, 7);
    const [before, after] = splitContentAt(content, 7);
    assert.equal(
      contentToText(after),
      '',
      'an end-of-line split must leave nothing after the caret',
    );
    assert.equal(contentToText(before), 'Homeabc');
  });

  test('pressing Enter at the visible start of a line leaves nothing before the caret', () => {
    const content = [pageMention('p1', 'Home'), txt('abc')];
    const [before, after] = splitContentAt(content, 0);
    assert.equal(contentToText(before), '');
    assert.equal(contentToText(after), 'Homeabc');
  });
});

// ── The concatenation invariant, swept at every offset ──

describe('splitContentAt concatenation invariant with both mention types', () => {
  for (const { name, content } of AGREEMENT_CASES) {
    const full = contentToText(content);

    test(`${name}: before+after equals the whole at every offset in 0..${full.length}`, () => {
      for (let offset = 0; offset <= full.length; offset++) {
        const [before, after] = splitContentAt(content, offset);
        assert.equal(
          contentToText(before) + contentToText(after),
          full,
          `text lost or duplicated at offset ${offset} of ${full.length}`,
        );
      }
    });

    test(`${name}: each half is a real prefix/suffix of the visible text`, () => {
      // Stronger than concatenation alone: it also rules out the halves being
      // reordered or a mention being re-measured on the way out.
      for (let offset = 0; offset <= full.length; offset++) {
        const [before, after] = splitContentAt(content, offset);
        const beforeText = contentToText(before);
        assert.equal(
          full.startsWith(beforeText),
          true,
          `before half is not a prefix at offset ${offset}`,
        );
        assert.equal(
          full.endsWith(contentToText(after)),
          true,
          `after half is not a suffix at offset ${offset}`,
        );
        // A mention straddling the caret goes to `before` whole, so the before
        // half can only ever run past the caret, never fall short of it.
        assert.equal(
          beforeText.length >= offset,
          true,
          `before half ended early at offset ${offset}`,
        );
      }
    });
  }
});
