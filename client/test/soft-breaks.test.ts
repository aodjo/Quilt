/**
 * soft-breaks.test - A newline inside a text run is a soft break and survives.
 *
 * A '\n' in a text run is what the user typed with Shift+Enter. Loading used to
 * route any non-codeBlock containing one through splitBlockByNewlines, which
 * exploded it into one block per line: block boundaries the user never asked
 * for, the original block id thrown away, and - because that path took an early
 * `continue` - every child block destroyed and the truncated tree written back
 * on the next save.
 *
 * That split is gone. `.quilt-editable` is `white-space: pre-wrap`, so a newline
 * in a text node renders as a line break with no help from the model, which is
 * how codeBlock has always worked. These tests hold that line: one block in,
 * one block out, with everything inside it intact.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseContent, serializeBlocks } from '../src/lib/editor/serialization.ts';
import { blk, txt, pageMention, userMention, roundTrip } from './helpers.ts';

// ── Current behavior: the block is exploded ──

// ── A newline does not create blocks ──

describe('soft breaks: a newline is preserved, not exploded', () => {
  test('a paragraph containing one newline stays one block', () => {
    const blocks = parseContent(
      serializeBlocks([blk('b1', 'paragraph', { content: [txt('line one\nline two')] })]),
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].content.length, 1);
    assert.equal(
      blocks[0].content[0].type === 'text' && blocks[0].content[0].text,
      'line one\nline two',
    );
  });

  test('N newlines still produce exactly one block', () => {
    const blocks = parseContent(
      serializeBlocks([blk('b1', 'paragraph', { content: [txt('a\nb\nc\nd')] })]),
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].text, 'a\nb\nc\nd');
  });

  test('consecutive newlines are preserved verbatim, not turned into empty blocks', () => {
    const blocks = parseContent(
      serializeBlocks([blk('b1', 'paragraph', { content: [txt('one\n\ntwo')] })]),
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].text, 'one\n\ntwo');
  });

  test('a trailing newline is preserved and produces no trailing block', () => {
    const blocks = parseContent(
      serializeBlocks([blk('b1', 'paragraph', { content: [txt('one\n')] })]),
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].text, 'one\n');
  });

  test('the block type and props are untouched', () => {
    const blocks = parseContent(
      serializeBlocks([
        blk('b1', 'heading', {
          content: [txt('one\ntwo')],
          props: { textColor: 'red', backgroundColor: 'blue', textAlignment: 'center', level: 2 },
        }),
      ]),
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'heading');
    assert.equal(blocks[0].props.textColor, 'red');
    assert.equal(blocks[0].props.backgroundColor, 'blue');
    assert.equal(blocks[0].props.textAlignment, 'center');
    assert.equal(blocks[0].props.level, 2);
  });

  test('the original block id is kept', () => {
    // The id is what comments, anchors and the undo stack refer to. Minting a
    // fresh one on load silently breaks every reference to the block.
    const blocks = parseContent(
      serializeBlocks([blk('b1', 'paragraph', { content: [txt('one\ntwo')] })]),
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].id, 'b1');
  });

  test('a codeBlock keeps its newlines, as it always has', () => {
    const source = [
      blk('b1', 'codeBlock', { content: [txt('const a = 1;\nconst b = 2;\n\nreturn a + b;')] }),
    ];
    const blocks = parseContent(serializeBlocks(source));
    assert.equal(blocks.length, 1);
    assert.equal(
      blocks[0].content[0].type === 'text' && blocks[0].content[0].text,
      'const a = 1;\nconst b = 2;\n\nreturn a + b;',
    );
    assert.equal(roundTrip(source), serializeBlocks(source));
  });
});

// ── Everything inside the block survives with it ──

describe('soft breaks: content is preserved in place', () => {
  test('inline styles are untouched by a newline in the run', () => {
    const blocks = parseContent(
      serializeBlocks([
        blk('b1', 'paragraph', {
          content: [txt('one\ntwo', { bold: true, italic: true, textColor: 'red' })],
        }),
      ]),
    );
    assert.equal(blocks.length, 1);
    const run = blocks[0].content[0];
    assert.equal(run.type, 'text');
    assert.equal(run.type === 'text' && run.text, 'one\ntwo');
    assert.deepEqual(run.type === 'text' && run.styles, {
      bold: true,
      italic: true,
      code: false,
      underline: false,
      strikethrough: false,
      textColor: 'red',
    });
  });

  test('separate runs keep their own styles and their order', () => {
    const blocks = parseContent(
      serializeBlocks([
        blk('b1', 'paragraph', {
          content: [txt('bold\nplain', { bold: true }), txt('code', { code: true })],
        }),
      ]),
    );
    assert.equal(blocks.length, 1);
    assert.deepEqual(
      blocks[0].content.map((c) => c.type === 'text' && c.text),
      ['bold\nplain', 'code'],
    );
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].styles.bold, true);
    assert.equal(blocks[0].content[1].type === 'text' && blocks[0].content[1].styles.code, true);
  });

  test('mentions survive intact and keep their position in the run order', () => {
    const source = [
      blk('b1', 'paragraph', {
        content: [
          pageMention('pg-1', 'Home'),
          txt('one\ntwo'),
          userMention('u-1', 'ada'),
          txt('tail'),
        ],
      }),
    ];
    const blocks = parseContent(serializeBlocks(source));
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0].content, [
      pageMention('pg-1', 'Home'),
      txt('one\ntwo'),
      userMention('u-1', 'ada'),
      txt('tail'),
    ]);
  });

  test('a latex run survives alongside a newline', () => {
    const source = [
      blk('b1', 'paragraph', {
        content: [txt('a\nb'), txt('E=mc^2', { latex: true })],
      }),
    ];
    const blocks = parseContent(serializeBlocks(source));
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].content[1].type === 'text' && blocks[0].content[1].styles.latex, true);
    assert.equal(roundTrip(source), serializeBlocks(source));
  });
});

describe('soft breaks: the data loss that used to happen here', () => {
  test('child blocks survive a parent whose text contains a newline', () => {
    // The split path used to `continue` past the children branch, so every
    // descendant was destroyed on load and the truncated tree was written back
    // on the next save. That was unrecoverable loss, not just a shape change.
    const source = [
      blk('parent', 'bulletListItem', {
        content: [txt('line one\nline two')],
        children: [blk('child', 'bulletListItem', { content: [txt('IMPORTANT CHILD')] })],
      }),
    ];
    const reloaded = parseContent(serializeBlocks(source));
    const survivingText = JSON.stringify(reloaded);
    assert.ok(
      survivingText.includes('IMPORTANT CHILD'),
      'a child block must not vanish because its parent contained a soft break',
    );
  });

  test('a soft break inside a paragraph survives a save/load/save cycle', () => {
    // One block in, one block out. Asserted as the round-trip property rather
    // than as a literal expected string, because that property is what the
    // storage layer depends on.
    const source = [blk('b1', 'paragraph', { content: [txt('line one\nline two')] })];
    assert.equal(
      roundTrip(source),
      serializeBlocks(source),
      'a paragraph containing a soft break must survive a storage round trip unchanged',
    );
  });

  test('a second round trip is a fixed point', () => {
    // Nothing is rewritten on load any more, so the first round trip is already
    // the fixed point rather than the point where damage settles.
    const source = [blk('b1', 'paragraph', { content: [txt('line one\nline two')] })];
    const once = roundTrip(source);
    assert.equal(serializeBlocks(parseContent(once)), once);
  });

  test('markdown-sourced code blocks stay a single block on reload', () => {
    // The markdown parser emits sparse styles, so pass 1 -> pass 2 legitimately
    // differs. What matters is that the code block stays a single block and that
    // the normalized form is a fixed point.
    const once = serializeBlocks(parseContent('```\na\nb\n```'));
    const twice = serializeBlocks(parseContent(once));
    assert.equal(parseContent(once).length, 1, 'the code block must not be split by its newlines');
    assert.equal(parseContent(twice).length, 1);
    assert.equal(serializeBlocks(parseContent(twice)), twice);
  });
});
