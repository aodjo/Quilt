/**
 * serialization.test - Round-trip stability and parse robustness.
 *
 * The round-trip property asserted here is the regression net for the queued
 * storage-layer rewrite: saving, reloading and saving again must produce byte
 * identical output for every document shape the editor can build. Anything that
 * breaks it is silent data mutation on the user's next save.
 *
 * The parse-robustness block covers the guard that stops a load failure from
 * becoming data loss: JSON-shaped content that will not parse must come back as
 * a marked placeholder that serializes to the ORIGINAL bytes.
 *
 * Nothing here touches the filesystem, so no temp directory or cleanup is needed.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseContent, serializeBlocks, isParseError } from '../src/lib/editor/serialization.ts';
import { sealText } from '../src/lib/crypto/envelope.ts';
import type { Block } from '../src/lib/editor/types.ts';
import { blk, txt, pageMention, userMention, roundTrip, stripIds } from './helpers.ts';

// ── Round-trip corpus ──

/** One long paragraph, well past any plausible chunking boundary. */
const LONG_TEXT = 'lorem ipsum dolor sit amet '.repeat(2000);

/** Representative documents, each already in the canonical on-disk shape. */
const CORPUS: Array<{ name: string; blocks: Block[] }> = [
  {
    name: 'plain paragraph',
    blocks: [blk('b1', 'paragraph', { content: [txt('Hello world')] })],
  },
  {
    name: 'every inline style',
    blocks: [
      blk('b1', 'paragraph', {
        content: [
          txt('b', { bold: true }),
          txt('i', { italic: true }),
          txt('c', { code: true }),
          txt('u', { underline: true }),
          txt('s', { strikethrough: true }),
          txt('all', {
            bold: true,
            italic: true,
            code: true,
            underline: true,
            strikethrough: true,
          }),
          txt('col', { textColor: 'red', backgroundColor: 'yellow' }),
          txt('link', { link: 'https://example.com/a?b=c&d=e' }),
        ],
      }),
    ],
  },
  {
    name: 'multiple adjacent runs with identical styles',
    blocks: [
      blk('b1', 'paragraph', {
        content: [txt('one', { bold: true }), txt('two', { bold: true }), txt('three')],
      }),
    ],
  },
  {
    name: 'page mention and user mention',
    blocks: [
      blk('b1', 'paragraph', {
        content: [
          txt('see '),
          pageMention('pg-1', 'Home'),
          txt(' and '),
          userMention('u-1', 'ada'),
          txt('.'),
        ],
      }),
    ],
  },
  {
    name: 'inline formula run',
    blocks: [
      blk('b1', 'paragraph', {
        content: [txt('mass energy: '), txt('E = mc^2', { latex: true })],
      }),
    ],
  },
  {
    name: 'math block with latex prop',
    blocks: [blk('b1', 'mathBlock', { props: { latex: '\\int_0^\\infty e^{-x}\\,dx = 1' } })],
  },
  {
    name: 'code block with language and newlines',
    blocks: [
      blk('b1', 'codeBlock', {
        props: { language: 'typescript' },
        content: [txt('const a = 1;\nconst b = 2;\n\nreturn a + b;')],
      }),
    ],
  },
  {
    name: 'headings at every level',
    blocks: [
      blk('b1', 'heading', { props: { level: 1 }, content: [txt('H1')] }),
      blk('b2', 'heading', { props: { level: 2 }, content: [txt('H2')] }),
      blk('b3', 'heading', { props: { level: 3 }, content: [txt('H3')] }),
    ],
  },
  {
    name: 'list items of every kind',
    blocks: [
      blk('b1', 'bulletListItem', { content: [txt('bullet')] }),
      blk('b2', 'numberedListItem', { content: [txt('numbered')] }),
      blk('b3', 'checkListItem', { props: { checked: true }, content: [txt('checked')] }),
      blk('b4', 'checkListItem', { props: { checked: false }, content: [txt('unchecked')] }),
      blk('b5', 'quote', { content: [txt('quoted')] }),
    ],
  },
  {
    name: 'nested children three levels deep',
    blocks: [
      blk('b1', 'bulletListItem', {
        content: [txt('level 1')],
        children: [
          blk('b2', 'bulletListItem', {
            content: [txt('level 2')],
            children: [blk('b3', 'bulletListItem', { content: [txt('level 3')] })],
          }),
        ],
      }),
    ],
  },
  {
    name: 'empty blocks',
    blocks: [
      blk('b1', 'paragraph'),
      blk('b2', 'paragraph', { content: [txt('between')] }),
      blk('b3', 'paragraph'),
    ],
  },
  {
    name: 'url embed',
    blocks: [blk('b1', 'urlEmbed', { props: { url: 'https://example.com/video' } })],
  },
  {
    name: 'block level props',
    blocks: [
      blk('b1', 'paragraph', {
        props: { textColor: 'blue', backgroundColor: 'pink', textAlignment: 'center' },
        content: [txt('coloured')],
      }),
    ],
  },
  {
    name: 'unicode, emoji and RTL',
    blocks: [
      blk('b1', 'paragraph', { content: [txt('héllo 世界 👋🏽 café naïve')] }),
      blk('b2', 'paragraph', { content: [txt('مرحبا بالعالم')] }),
      blk('b3', 'paragraph', { content: [txt('👨‍👩‍👧‍👦 family zwj sequence')] }),
      blk('b4', 'paragraph', { content: [txt('quotes " backslash \\ tab \t')] }),
    ],
  },
  {
    name: 'very long block',
    blocks: [blk('b1', 'paragraph', { content: [txt(LONG_TEXT)] })],
  },
  {
    name: 'kitchen sink document',
    blocks: [
      blk('b1', 'heading', { props: { level: 1 }, content: [txt('Title', { bold: true })] }),
      blk('b2', 'paragraph', {
        content: [txt('intro with '), pageMention('pg-9', 'Roadmap'), txt(' inline.')],
      }),
      blk('b3', 'codeBlock', { props: { language: 'js' }, content: [txt('x();\ny();')] }),
      blk('b4', 'bulletListItem', {
        content: [txt('a')],
        children: [blk('b5', 'bulletListItem', { content: [txt('b')] })],
      }),
      blk('b6', 'paragraph'),
    ],
  },
];

describe('round trips', () => {
  for (const { name, blocks } of CORPUS) {
    test(`${name}: save/load/save is byte identical`, () => {
      assert.equal(roundTrip(blocks), serializeBlocks(blocks));
    });

    test(`${name}: a second round trip changes nothing`, () => {
      const once = roundTrip(blocks);
      assert.equal(serializeBlocks(parseContent(once)), once);
    });

    test(`${name}: reloading yields structurally identical blocks`, () => {
      // JSON round trip drops the `undefined`-valued `level`/`checked` keys that
      // normalizeBlocks always assigns, matching what actually reaches storage.
      const reloaded = JSON.parse(JSON.stringify(parseContent(serializeBlocks(blocks))));
      assert.deepEqual(reloaded, blocks);
    });
  }

  test('the whole corpus concatenated into one document round trips', () => {
    const all = CORPUS.flatMap((c) => c.blocks).map((b, i) => ({ ...b, id: `all-${i}` }));
    assert.equal(roundTrip(all), serializeBlocks(all));
  });

  test('normalization is a fixed point for non-canonical input', () => {
    // A document written by an older build: sparse styles, missing props.
    const legacy = '[{"id":"x","type":"paragraph","content":[{"type":"text","text":"hi"}]}]';
    const once = serializeBlocks(parseContent(legacy));
    assert.notEqual(once, legacy, 'the first pass is expected to fill in defaults');
    assert.equal(serializeBlocks(parseContent(once)), once, 'the second pass must be stable');
  });
});

// ── Markdown parsing ──

describe('legacy markdown input', () => {
  const MARKDOWN = [
    '# Heading one',
    '## Heading two',
    '### Heading three',
    'A plain paragraph.',
    '- bullet a',
    '* bullet b',
    '1. numbered a',
    '2. numbered b',
    '- [x] done',
    '- [ ] todo',
    '> a quote',
    '```',
    'const x = 1;',
    'const y = 2;',
    '```',
  ].join('\n');

  test('parses each markdown construct into the right block type', () => {
    const blocks = parseContent(MARKDOWN);
    assert.deepEqual(
      blocks.map((b) => b.type),
      [
        'heading',
        'heading',
        'heading',
        'paragraph',
        'bulletListItem',
        'bulletListItem',
        'numberedListItem',
        'numberedListItem',
        'checkListItem',
        'checkListItem',
        'quote',
        'codeBlock',
      ],
    );
    assert.deepEqual(
      blocks.filter((b) => b.type === 'heading').map((b) => b.props.level),
      [1, 2, 3],
    );
    assert.deepEqual(
      blocks.filter((b) => b.type === 'checkListItem').map((b) => b.props.checked),
      [true, false],
    );
    assert.equal(
      blocks[11].content[0].type === 'text' && blocks[11].content[0].text,
      'const x = 1;\nconst y = 2;',
    );
  });

  test('markdown is never treated as a parse error', () => {
    assert.equal(isParseError(parseContent(MARKDOWN)), false);
  });

  test('legacy markdown retains addressable block IDs before its first save', () => {
    const ids = (source: string) => parseContent(source).map(({ id }) => id);
    const original = ids(MARKDOWN);
    assert.deepEqual(ids(MARKDOWN), original);
    assert.deepEqual(ids(JSON.stringify({ format: 'markdown', content: MARKDOWN })), original);
    assert.equal(new Set(original).size, original.length);
    assert.notEqual(ids(MARKDOWN.replace('Heading one', 'Heading two'))[0], original[0]);
  });

  test('markdown output reaches a fixed point after one normalization pass', () => {
    // The markdown parser emits sparse `styles: {}` runs, so the first reload
    // fills in the disk shape. Everything after that must be stable.
    const once = serializeBlocks(parseContent(MARKDOWN));
    const twice = serializeBlocks(parseContent(once));
    assert.notEqual(twice, once, 'the first pass is expected to fill in style defaults');
    assert.equal(serializeBlocks(parseContent(twice)), twice, 'the second pass must be stable');
  });

  test('markdown block structure is unchanged by re-normalization', () => {
    const once = parseContent(MARKDOWN);
    const twice = parseContent(serializeBlocks(once));
    assert.deepEqual(
      twice.map((b) => b.type),
      once.map((b) => b.type),
    );
    assert.deepEqual(
      twice.map((b) => b.id),
      once.map((b) => b.id),
    );
  });

  test('horizontal rules are stripped to empty paragraphs', () => {
    const blocks = parseContent('a\n---\nb');
    assert.deepEqual(
      stripIds(blocks).map((b) => b.content.length),
      [1, 0, 1],
    );
  });

  test('an unclosed code fence still yields a code block', () => {
    const blocks = parseContent('```\nunterminated\n');
    assert.equal(blocks.at(-1)?.type, 'codeBlock');
  });

  test('a markdown wrapper object is unwrapped and parsed', () => {
    const blocks = parseContent(JSON.stringify({ format: 'markdown', content: '# Wrapped' }));
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'heading');
    assert.equal(blocks[0].props.level, 1);
  });

  test('a markdown wrapper with no content yields one empty paragraph', () => {
    const blocks = parseContent(JSON.stringify({ format: 'markdown' }));
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'paragraph');
    assert.deepEqual(blocks[0].content, []);
  });
});

// ── Parse robustness ──

describe('parse robustness', () => {
  test('missing IDs are stable across reads and canonical storage, including nested blocks', () => {
    const raw = JSON.stringify([{ id: 'existing', children: [{}] }, {}]);
    const blocks = parseContent(raw);
    assert.equal(blocks[0].id, 'existing');
    assert.notEqual(blocks[0].children[0].id, blocks[1].id);
    assert.deepEqual(parseContent(raw), blocks);
    assert.deepEqual(parseContent(serializeBlocks(blocks)), blocks);
  });

  test('empty input yields a single empty paragraph', () => {
    const blocks = parseContent('');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'paragraph');
    assert.equal(isParseError(blocks), false);
  });

  test('a JSON array of blocks parses', () => {
    const blocks = parseContent(
      '[{"id":"a","type":"quote","content":[{"type":"text","text":"q"}]}]',
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'quote');
    assert.equal(blocks[0].id, 'a');
  });

  test('an empty JSON array still yields one paragraph', () => {
    const blocks = parseContent('[]');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'paragraph');
    assert.equal(isParseError(blocks), false);
  });

  test('a JSON object that is neither array nor markdown wrapper yields one paragraph', () => {
    const blocks = parseContent('{"foo":1}');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'paragraph');
    assert.equal(isParseError(blocks), false);
  });

  test('unknown block types degrade to paragraph without throwing', () => {
    const raw = JSON.stringify([
      { id: 'a', type: 'videoEmbed', content: [{ type: 'text', text: 'x' }] },
      { id: 'b', type: '', content: [] },
      { id: 'c', content: [] },
    ]);
    const blocks = parseContent(raw);
    assert.deepEqual(
      blocks.map((b) => b.type),
      ['paragraph', 'paragraph', 'paragraph'],
    );
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].text, 'x');
    assert.equal(isParseError(blocks), false);
  });

  test('a null block type degrades to paragraph', () => {
    const blocks = parseContent('[{"id":"a","type":null,"content":[]}]');
    assert.equal(blocks[0].type, 'paragraph');
  });

  test('non-object array entries degrade to empty paragraphs', () => {
    const blocks = parseContent('[1,2,3]');
    assert.equal(blocks.length, 3);
    assert.deepEqual(
      blocks.map((b) => b.type),
      ['paragraph', 'paragraph', 'paragraph'],
    );
  });

  test('unknown inline content types are filtered out', () => {
    const blocks = parseContent(
      '[{"id":"a","type":"paragraph","content":[{"type":"bogus","x":1},{"type":"text","text":"ok"}]}]',
    );
    assert.equal(blocks[0].content.length, 1);
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].text, 'ok');
  });

  test('a mention missing every field gets safe defaults', () => {
    const blocks = parseContent('[{"id":"a","type":"paragraph","content":[{"type":"mention"}]}]');
    assert.deepEqual(blocks[0].content[0], {
      type: 'mention',
      mentionType: 'user',
      id: '',
      name: '',
    });
  });

  test('a text run missing its text gets an empty string', () => {
    const blocks = parseContent('[{"id":"a","type":"paragraph","content":[{"type":"text"}]}]');
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].text, '');
  });

  test('non-array content becomes empty content', () => {
    const blocks = parseContent('[{"id":"a","type":"paragraph","content":"oops"}]');
    assert.deepEqual(blocks[0].content, []);
  });

  test('a block with no id gets one generated', () => {
    const blocks = parseContent('[{"type":"paragraph","content":[]}]');
    assert.equal(typeof blocks[0].id, 'string');
    assert.ok(blocks[0].id.length > 0);
  });
});

// ── Parse-error placeholder: the data-loss guard ──

describe('parse-error placeholder', () => {
  const TRUNCATED = '[{"id":"a","type":"paragraph","content":[{"type":"text","text":"impor';
  const CORRUPT_OBJECT = '{"format":"markdown","content":"hi"';

  test('truncated JSON array returns the placeholder', () => {
    assert.equal(isParseError(parseContent(TRUNCATED)), true);
  });

  test('truncated JSON object returns the placeholder', () => {
    assert.equal(isParseError(parseContent(CORRUPT_OBJECT)), true);
  });

  test('valid JSON whose entries are unnormalizable returns the placeholder', () => {
    // `null` entries make normalizeBlocks throw on `b.type`.
    assert.equal(isParseError(parseContent('[null]')), true);
  });

  test('the placeholder keeps the original bytes verbatim as its text', () => {
    const blocks = parseContent(TRUNCATED);
    assert.equal(blocks[0].content[0].type === 'text' && blocks[0].content[0].text, TRUNCATED);
  });

  test('serializeBlocks writes the ORIGINAL raw text back, not JSON', () => {
    for (const raw of [TRUNCATED, CORRUPT_OBJECT, '[null]']) {
      const blocks = parseContent(raw);
      assert.equal(
        serializeBlocks(blocks),
        raw,
        'a save while an unreadable document is open must not overwrite it',
      );
    }
  });

  test('an unreadable document survives repeated load/save cycles unchanged', () => {
    let current = TRUNCATED;
    for (let i = 0; i < 5; i++) {
      current = serializeBlocks(parseContent(current));
    }
    assert.equal(current, TRUNCATED);
  });

  test('isParseError is false for ordinary documents', () => {
    assert.equal(isParseError(parseContent('[]')), false);
    assert.equal(isParseError(parseContent('# hi')), false);
    assert.equal(isParseError(parseContent('')), false);
    assert.equal(isParseError([]), false);
  });

  test('isParseError needs exactly one block with the marker id', () => {
    const marker = parseContent(TRUNCATED)[0];
    assert.equal(isParseError([marker, marker]), false);
  });

  test('KNOWN HAZARD: a real block reusing the marker id serializes as raw text', () => {
    // Documents a latent footgun rather than a live bug: the marker id is a
    // magic string, so any single-block document that happens to carry it is
    // written back as plain text instead of JSON. Nothing in the app mints this
    // id today, but the storage rewrite should replace the sentinel with an
    // out-of-band flag.
    const impostor = [blk('__quilt-parse-error__', 'paragraph', { content: [txt('real text')] })];
    assert.equal(isParseError(impostor), true);
    assert.equal(serializeBlocks(impostor), 'real text');
  });
});

// ── serializeBlocks ──

describe('serializeBlocks', () => {
  test('produces parseable JSON for ordinary blocks', () => {
    const blocks = [blk('b1', 'paragraph', { content: [txt('hi')] })];
    assert.deepEqual(JSON.parse(serializeBlocks(blocks)), blocks);
  });

  test('serializes an empty document as an empty array', () => {
    assert.equal(serializeBlocks([]), '[]');
  });

  test('an empty array reloads as a single empty paragraph', () => {
    const blocks = parseContent(serializeBlocks([]));
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0].content, []);
  });
});

// ── Encryption envelopes ──

describe('ciphertext is never rendered as markdown', () => {
  /** A real sealed envelope, produced the same way the app produces them. */
  async function sealed(text: string): Promise<string> {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    return sealText(key, text);
  }

  test('a sealed note parses to the read-only placeholder, not a paragraph', async () => {
    // Left to the markdown branch, the editor mounts read-write on one paragraph
    // of base64 and the first keystroke saves over the note.
    const blocks = parseContent(await sealed('# 제목\n\n본문입니다'));
    assert.equal(blocks.length, 1);
    assert.ok(isParseError(blocks), 'ciphertext must be reported as unparseable');
  });

  test('every envelope shape is caught, not just the common one', async () => {
    for (const text of ['', 'a', '한글', 'x'.repeat(5000), '[{"type":"paragraph"}]']) {
      const blocks = parseContent(await sealed(text));
      assert.ok(
        isParseError(blocks),
        `envelope of ${JSON.stringify(text.slice(0, 12))} slipped through`,
      );
    }
  });

  test('ordinary content is not mistaken for an envelope', () => {
    // The sniff must not swallow real notes. Base64-looking prose is the risk.
    for (const raw of [
      'hello world',
      '# heading',
      '[{"type":"paragraph","content":[]}]',
      '{"format":"markdown","content":"x"}',
      'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=', // valid base64, version byte 'A' = 65
      'Zm9vYmFyYmF6cXV1eGNvcmdlZ3JhdWx0Z2FycGx5Zg==',
    ]) {
      assert.ok(!isParseError(parseContent(raw)), `${raw.slice(0, 24)} was misread as ciphertext`);
    }
  });
});
