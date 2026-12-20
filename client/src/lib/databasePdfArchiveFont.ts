import { Font } from 'fonteditor-core';

/** Keeps each PDF self-contained without embedding the entire CJK font in every ZIP entry. */
export function subsetDatabasePdfFont(fontBytes: ArrayBuffer | Uint8Array, text: Iterable<string>): Uint8Array {
  const source = fontBytes instanceof Uint8Array ? fontBytes : new Uint8Array(fontBytes);
  const codePoints = new Set([0x2026, 0xfffd]);
  for (let character = 32; character <= 126; character++) codePoints.add(character);
  for (const value of text) {
    for (const character of value.normalize('NFC')) {
      const codePoint = character.codePointAt(0)!;
      if (codePoint >= 32) codePoints.add(codePoint);
    }
  }

  try {
    const input = fontBytes instanceof ArrayBuffer ? fontBytes : Uint8Array.from(source).buffer;
    const font = Font.create(input, { type: 'ttf', subset: [...codePoints].sort((a, b) => a - b), hinting: true });
    const result = font.write({ type: 'ttf', hinting: true });
    if (typeof result === 'string') return source;
    const bytes = result instanceof Uint8Array ? result : new Uint8Array(result);
    return bytes.length < source.length ? bytes : source;
  } catch {
    return source;
  }
}
