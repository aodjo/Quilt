import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSearch, originalSearchOffset, searchHighlights } from '../src/lib/searchText.ts';

test('search highlights preserve original text through Unicode expansion and composition', () => {
  for (const [text, query, expected] of [
    ['ﬃ'.repeat(100) + 'needle', 'needle', 'needle'],
    ['ＦＯＯ', 'foo', 'ＦＯＯ'],
    ['한글', '한글', '한글'],
    ['한글', '한글', '한글'],
    ['İstanbul', 'i', 'İ'],
    ['  A\n  B', 'a b', 'AB'],
  ]) {
    const ranges = searchHighlights(text, query);
    assert.equal(ranges.map((range) => text.slice(range.start, range.end)).join(''), expected);
  }
  assert.equal(originalSearchOffset('ﬃ'.repeat(100) + 'needle', 300), 100);
  assert.equal(normalizeSearch(' ＦＯＯ  한글 '), 'foo 한글');
});

test('overlapping normalized matches produce safe non-overlapping literal highlights', () => {
  assert.deepEqual(searchHighlights('<script>%_\\</script>', '%_\\'), [{ start: 8, end: 11 }]);
  assert.deepEqual(searchHighlights('foobar', 'foo foobar'), [{ start: 0, end: 6 }]);
  assert.deepEqual(searchHighlights('ﬃ', 'f fi'), [{ start: 0, end: 1 }]);
  assert.deepEqual(searchHighlights('text', '  '), []);
});
