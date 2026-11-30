import { useEffect, useRef, useState } from 'react';
import { LINE_FRACTIONS } from './asciiFigures';

/**
 * A note, drawn as it decrypts.
 *
 * The second computed artifact in the app, and the counterpart to the globe:
 * where that one is organic and dense, this is geometric and sparse, so the two
 * read as the same voice rather than the same object.
 *
 * What it shows is the product's one idea. Each line sweeps left to right, with
 * cipher characters churning at the leading edge and settled rules behind it —
 * text arriving out of noise, which is literally what opening a page here does.
 * It runs once and then holds; a loop on an empty screen nags.
 */

/** Frame of the sheet. Box drawing, so the note reads as paper next to the globe. */
const SHEET_WIDTH = 34;

/** Characters that churn at the decrypting edge. */
const CIPHER = '#%@*&$?!/\\<>=+~^';

/** Settled body text. */
const RULE = '─';

/** How many characters wide the churning edge is. */
const EDGE = 3;

/** Seconds each line takes to resolve. */
const LINE_DURATION = 0.55;

/** Seconds between one line starting and the next. */
const LINE_STAGGER = 0.11;

/** Builds one frame of the sheet at a given elapsed time. */
function renderSheet(elapsed: number, settled: boolean): string {
  const inner = SHEET_WIDTH - 2;
  const pad = 3;
  const writable = inner - pad * 2;

  const lines: string[] = [];
  lines.push(`╭${'─'.repeat(inner)}╮`);
  lines.push(`│${' '.repeat(inner)}│`);

  LINE_FRACTIONS.forEach((fraction, index) => {
    const target = Math.round(writable * fraction);
    let body = '';

    if (target === 0) {
      body = ' '.repeat(writable);
    } else {
      // Each line starts a beat after the one above it, so the sheet resolves
      // top to bottom the way a page is read.
      const start = index * LINE_STAGGER;
      const progress = settled ? 1 : Math.max(0, Math.min(1, (elapsed - start) / LINE_DURATION));
      const revealed = Math.round(target * progress);

      for (let i = 0; i < writable; i++) {
        if (i < revealed - EDGE) {
          body += RULE;
        } else if (i < revealed) {
          // Re-rolled every frame on purpose: a fixed character here would
          // read as a typo in the rule rather than as churn.
          body += CIPHER[Math.floor(Math.random() * CIPHER.length)] as string;
        } else {
          body += ' ';
        }
      }
    }

    lines.push(`│${' '.repeat(pad)}${body}${' '.repeat(pad)}│`);
  });

  lines.push(`│${' '.repeat(inner)}│`);
  lines.push(`╰${'─'.repeat(inner)}╯`);
  return lines.join('\n');
}

/** True when the viewer has asked the system to minimise animation. */
function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/** Total time for every line to finish. */
const TOTAL = LINE_FRACTIONS.length * LINE_STAGGER + LINE_DURATION;

export function NoteGlyph() {
  // Resolved during the first render for reduced-motion viewers, so they never
  // see a frame of churn they did not ask for.
  const [frame, setFrame] = useState(() => renderSheet(0, prefersReducedMotion()));
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (prefersReducedMotion()) return;

    let startedAt = 0;
    const tick = (now: number) => {
      if (startedAt === 0) startedAt = now;
      const elapsed = (now - startedAt) / 1000;

      if (elapsed >= TOTAL) {
        // Land on the settled sheet and stop. Nothing here needs to keep
        // moving once the note has arrived.
        setFrame(renderSheet(elapsed, true));
        return;
      }

      setFrame(renderSheet(elapsed, false));
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  return (
    <pre className="note-glyph" aria-hidden="true">
      {frame}
    </pre>
  );
}
