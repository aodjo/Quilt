export const normalizeSearch = (value: string) =>
  value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Map a normalized UTF-16 offset back to the original visible grapheme. */
export function originalSearchOffset(value: string, offset: number, end = false): number {
  let position = 0,
    started = false,
    space = false;
  for (const part of graphemes.segment(value)) {
    for (const character of part.segment.normalize('NFKC').toLowerCase()) {
      let normalized = character;
      if (/\s/u.test(character)) {
        if (!started || space) continue;
        normalized = ' ';
        space = true;
      } else {
        started = true;
        space = false;
      }
      if (offset < position + normalized.length)
        return part.index + (end ? part.segment.length : 0);
      position += normalized.length;
    }
  }
  return value.length;
}

/** Original-text ranges keep highlights correct for ligatures and composed text. */
export function searchHighlights(
  value: string,
  query: string,
): Array<{ start: number; end: number }> {
  const normalized = normalizeSearch(value),
    matches: Array<{ start: number; end: number }> = [];
  for (const term of new Set(normalizeSearch(query).split(' ').filter(Boolean))) {
    let index = normalized.indexOf(term);
    while (index >= 0 && matches.length < 100) {
      matches.push({
        start: originalSearchOffset(value, index),
        end: originalSearchOffset(value, index + term.length - 1, true),
      });
      index = normalized.indexOf(term, index + term.length);
    }
  }
  const merged: typeof matches = [];
  for (const match of matches.sort((a, b) => a.start - b.start)) {
    const previous = merged[merged.length - 1];
    if (previous && previous.end >= match.start) previous.end = Math.max(previous.end, match.end);
    else merged.push(match);
  }
  return merged;
}
