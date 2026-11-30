import { useEffect, useRef, useState } from 'react';
import {
  PAD_ROWS,
  PAD_COLS,
  renderGlobeGrid,
  renderLockGrid,
  renderNoteGrid,
} from './asciiFigures';

/**
 * A rotating ASCII globe that a click turns into a note.
 *
 *
 * Every frame is computed rather than played back: each character cell is
 * unprojected onto a sphere, rotated about the polar axis, tested against a
 * coarse landmass map, and shaded by a light fixed in view space — so the
 * surface turns under a stationary sun, the way the real thing does.
 *
 * Character cells are about twice as tall as they are wide, so the grid uses
 * twice as many columns as rows to come out round.
 *
 * Clicking scatters every cell and swaps the source figure while the pieces are
 * still in the air, so the same debris settles into the other shape. Both
 * figures share one grid for exactly that reason.
 */

/** True when the viewer has asked the system to minimise animation. */
function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/**
 * Rotation the still frame is held at.
 *
 * Chosen so the reduced-motion render lands on the Atlantic, with the Americas
 * and Africa both in view — a frame that still reads as Earth without moving.
 */
const STILL_SPIN = 0.6;

// ── Hover physics ──
//
// Characters are thrown OUT of the grid rather than the surface being warped.
// Each cell holds a 2D offset; drawing scatters every glyph to where its offset
// puts it, which leaves a hole behind and piles glyphs up where they land. The
// holes are the point — a warp that only slides the pattern around reads as
// stretching, not as debris.

/** Radius of the cursor's influence, in character cells (aspect corrected). */
const BLAST_RADIUS = 7;

/**
 * Outward velocity kick as the cursor reaches a cell, in cells/s.
 *
 * An impulse, not a sustained push: a constant force just holds a crater open
 * under the cursor, while a kick sends each glyph off on its own and lets the
 * spring drag it home.
 */
const KICK = 60;

/** Restoring force. Sets the return period: 2π / sqrt(SPRING) seconds. */
const SPRING = 90;

/**
 * Damping.
 *
 * Critical damping is 2*sqrt(SPRING) ≈ 19, and anything near it kills the
 * overshoot. Well under it, so a glyph flies out, swings past its seat and
 * settles after a wobble.
 */
const DAMPING = 6;

/**
 * Distance the cursor must travel before it sets off the next blast, in cells.
 *
 * Blasts fire from a POINT, all at once. Kicking each cell as the cursor
 * happens to reach it spreads the launch over time and reads as a wake being
 * dragged through the globe; firing the whole radius together is what makes it
 * read as something detonating where you pointed.
 */
const BLAST_STEP = 1.6;

/**
 * Constant outward push while the cursor sits inside the radius, in cells/s².
 *
 * The blast alone fires only when the cursor MOVES, so holding still let the
 * spring win and the globe healed under a stationary pointer. This holds the
 * hole open: a cell settles where push balances spring, HOLD_FORCE / SPRING
 * cells out.
 */
const HOLD_FORCE = 470;

/**
 * Outward speed given to every cell when the figure is clicked, in cells/s.
 *
 * Larger than a hover blast and applied to the whole grid rather than a
 * radius: the morph has to clear the old figure completely, or pieces of it
 * are still visible when the new one lands.
 */
const MORPH_KICK = 46;

/**
 * Milliseconds after the click at which the source figure is swapped.
 *
 * Timed to land near the top of the arc. Swapping instantly shows the new
 * figure already in pieces, and swapping late lets the old one reassemble
 * before it is replaced — either way the change reads as a glitch instead of
 * as the same pieces rearranging.
 */
const MORPH_SWAP_MS = 130;

/** Travel limit, kept under the margin so debris never meets the grid edge. */
const MAX_TRAVEL = 6;

/** The figures a click cycles through. */
type Figure = 'globe' | 'lock' | 'note';

/**
 * Click order.
 *
 * Reach, then the lock that protects it, then the note it protects — the
 * product's sentence in three frames rather than an arbitrary rotation.
 */
const FIGURE_ORDER: Figure[] = ['globe', 'lock', 'note'];

interface Props {
  /** Character rows. Columns are twice this. */
  rows?: number;
  /** Radians per second. One full turn takes 2π / speed seconds. */
  speed?: number;
}

export function AsciiGlobe({ rows = 13, speed = 0.55 }: Props) {
  // The physics and the render both work in PADDED grid coordinates; the
  // sphere occupies the middle and the margin is where debris lands.
  const gridRows = rows + PAD_ROWS * 2;
  const gridCols = rows * 2 + PAD_COLS * 2;
  const [frame, setFrame] = useState(() => {
    const grid = renderGlobeGrid(rows, prefersReducedMotion() ? STILL_SPIN : 0);
    return grid.map((line) => line.join('')).join('\n');
  });

  const preRef = useRef<HTMLPreElement>(null);
  const rafRef = useRef<number | null>(null);
  /** Cursor position in cell coordinates, or null when it is away. */
  const pointerRef = useRef<{ col: number; row: number } | null>(null);
  /** Set by a click; the animation loop consumes it on its next frame. */
  const morphRef = useRef<{ col: number; row: number } | null>(null);
  /** Which figure is currently settled. Advanced by each click. */
  const figureRef = useRef<Figure>('globe');

  useEffect(() => {
    if (prefersReducedMotion()) return;

    const count = gridRows * gridCols;
    // Flat arrays rather than nested: this is touched for every cell every
    // frame, and the effect has to stay far cheaper than the sphere under it.
    const offsetCol = new Float32Array(count);
    const offsetRow = new Float32Array(count);
    const velCol = new Float32Array(count);
    const velRow = new Float32Array(count);
    /** Fixed per-cell strength. Rolled once; re-rolling every frame shimmers. */
    const jitter = new Float32Array(count);
    /** Fallback direction for the cell the cursor is exactly on top of. */
    const seedAngle = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      jitter[i] = 0.55 + Math.random() * 0.95;
      seedAngle[i] = Math.random() * Math.PI * 2;
    }

    /** Where the last blast went off, so the next one needs the cursor to move. */
    let lastBlast: { col: number; row: number } | null = null;

    let spin = 0;
    let grid = renderGlobeGrid(rows, spin);
    let lastSpinAt = 0;
    let last = 0;
    /** Timer id for the mid-flight swap, so a second click cannot leave one pending. */
    let swapTimer: ReturnType<typeof setTimeout> | null = null;

    /** The sphere itself only needs redrawing at the pace it visibly turns. */
    const SPIN_STEP_MS = 1000 / 14;

    const tick = (now: number) => {
      rafRef.current = requestAnimationFrame(tick);
      if (last === 0) last = now;
      // Clamped: a backgrounded tab resumes with a huge delta, which would
      // launch every glyph off the screen in a single step.
      const dt = Math.min((now - last) / 1000, 1 / 20);
      last = now;

      // A click scatters everything from the point it landed on, and the
      // source figure is swapped while the pieces are still in the air, so the
      // same debris settles into the other shape.
      const morph = morphRef.current;
      if (morph) {
        morphRef.current = null;
        for (let r = 0; r < gridRows; r++) {
          for (let c = 0; c < gridCols; c++) {
            const i = r * gridCols + c;
            const dxVisual = (c - morph.col) * 0.5;
            const dyVisual = r - morph.row;
            const dist = Math.hypot(dxVisual, dyVisual);
            let ux: number;
            let uy: number;
            if (dist < 0.001) {
              const a = seedAngle[i] as number;
              ux = Math.cos(a);
              uy = Math.sin(a);
            } else {
              ux = dxVisual / dist;
              uy = dyVisual / dist;
            }
            const power = MORPH_KICK * (jitter[i] as number);
            velCol[i] = (velCol[i] as number) + ux * power * 2;
            velRow[i] = (velRow[i] as number) + uy * power;
          }
        }

        if (swapTimer !== null) clearTimeout(swapTimer);
        swapTimer = setTimeout(() => {
          const at = FIGURE_ORDER.indexOf(figureRef.current);
          figureRef.current = FIGURE_ORDER[(at + 1) % FIGURE_ORDER.length] ?? 'globe';
          // Force the next frame to rebuild rather than wait for the spin tick.
          lastSpinAt = 0;
        }, MORPH_SWAP_MS);
      }

      const figure = figureRef.current;
      if (figure === 'note') {
        // The note is a flat sheet with nothing to turn, so it is built once
        // and then left alone; -1 marks the grid as already current.
        if (lastSpinAt !== -1) {
          grid = renderNoteGrid(gridRows, gridCols);
          lastSpinAt = -1;
        }
      } else if (lastSpinAt === -1 || now - lastSpinAt >= SPIN_STEP_MS) {
        // A fresh start after the note (lastSpinAt -1) must not integrate the
        // whole time the note was showing into one jump of spin.
        const step = lastSpinAt > 0 ? (now - lastSpinAt) / 1000 : 0;
        spin = (spin + speed * step) % (Math.PI * 2);
        grid = figure === 'lock' ? renderLockGrid(rows, spin) : renderGlobeGrid(rows, spin);
        lastSpinAt = now;
      }

      const pointer = pointerRef.current;
      if (!pointer) lastBlast = null;

      // One blast per frame at most, and only once the cursor has moved far
      // enough from the last one. Everything inside the radius launches from
      // this single point together.
      let blast: { col: number; row: number } | null = null;
      if (pointer) {
        const movedFar =
          !lastBlast ||
          Math.hypot((pointer.col - lastBlast.col) * 0.5, pointer.row - lastBlast.row) > BLAST_STEP;
        if (movedFar) {
          blast = pointer;
          lastBlast = { col: pointer.col, row: pointer.row };
        }
      }

      let moving = false;

      for (let r = 0; r < gridRows; r++) {
        for (let c = 0; c < gridCols; c++) {
          const i = r * gridCols + c;
          let vc = velCol[i] as number;
          let vr = velRow[i] as number;
          let oc = offsetCol[i] as number;
          let or_ = offsetRow[i] as number;

          // Two forces from the cursor, and they do different jobs. The blast
          // is an impulse that fires from a point when the cursor moves, and
          // it is what makes the burst read as a detonation. The hold is a
          // constant push that only exists while the cursor is inside the
          // radius, and it is what keeps the crater open instead of letting
          // the spring heal it under a stationary pointer.
          if (blast || pointer) {
            const origin = blast ?? pointer;
            if (origin) {
              // Columns are half as wide as rows are tall, so horizontal
              // distance is halved to keep the blast circular on screen.
              const dxVisual = (c - origin.col) * 0.5;
              const dyVisual = r - origin.row;
              const dist = Math.hypot(dxVisual, dyVisual);

              if (dist < BLAST_RADIUS) {
                // Direction is away from the origin. A cell the cursor sits
                // exactly on has no such direction, so it gets a fixed random
                // one — otherwise the centre is the one place nothing moves,
                // which is exactly where the burst should be loudest.
                let ux: number;
                let uy: number;
                if (dist < 0.001) {
                  const a = seedAngle[i] as number;
                  ux = Math.cos(a);
                  uy = Math.sin(a);
                } else {
                  ux = dxVisual / dist;
                  uy = dyVisual / dist;
                }
                const falloff = 1 - dist / BLAST_RADIUS;

                // ux is in visual units; columns are half as wide, so twice as
                // many of them cover the same distance.
                if (blast) {
                  const power = KICK * falloff * (jitter[i] as number);
                  vc += ux * power * 2;
                  vr += uy * power;
                }
                const hold = HOLD_FORCE * falloff * falloff * dt;
                vc += ux * hold * 2;
                vr += uy * hold;
              }
            }
          }

          vc += (-SPRING * oc - DAMPING * vc) * dt;
          vr += (-SPRING * or_ - DAMPING * vr) * dt;
          oc += vc * dt;
          or_ += vr * dt;

          const travel = Math.hypot(oc * 0.5, or_);
          if (travel > MAX_TRAVEL) {
            const k = MAX_TRAVEL / travel;
            oc *= k;
            or_ *= k;
            vc = 0;
            vr = 0;
          }

          velCol[i] = vc;
          velRow[i] = vr;
          offsetCol[i] = oc;
          offsetRow[i] = or_;
          if (Math.abs(oc) > 0.05 || Math.abs(or_) > 0.05) moving = true;
        }
      }

      // Scatter: start blank and throw each glyph to where its offset puts it.
      // Writing outward rather than reading inward is what leaves holes behind
      // and lets debris pile up where it lands.
      const out: string[][] = [];
      for (let r = 0; r < gridRows; r++) out.push(new Array<string>(gridCols).fill(' '));

      for (let r = 0; r < gridRows; r++) {
        const sourceRow = grid[r];
        if (!sourceRow) continue;
        for (let c = 0; c < gridCols; c++) {
          const ch = sourceRow[c];
          if (!ch || ch === ' ') continue;
          const i = r * gridCols + c;
          const tr = r + Math.round(offsetRow[i] as number);
          const tc = c + Math.round(offsetCol[i] as number);
          if (tr < 0 || tr >= gridRows || tc < 0 || tc >= gridCols) continue;
          const target = out[tr];
          if (target) target[tc] = ch;
        }
      }

      setFrame(out.map((line) => line.join('')).join('\n'));

      // Nothing displaced and the cursor gone: stop advancing the clock so the
      // next frame does not integrate a long idle gap.
      if (!moving && !pointer) last = now;
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (swapTimer !== null) clearTimeout(swapTimer);
    };
  }, [rows, gridRows, gridCols, speed]);

  /** Translates a pointer position into cell coordinates. */
  const handlePointerMove = (event: React.PointerEvent<HTMLPreElement>) => {
    const el = preRef.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    pointerRef.current = {
      col: ((event.clientX - box.left) / box.width) * gridCols,
      row: ((event.clientY - box.top) / box.height) * gridRows,
    };
  };

  /** Records where the click landed; the loop fires the morph on its next frame. */
  const handleClick = (event: React.MouseEvent<HTMLPreElement>) => {
    const el = preRef.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    morphRef.current = {
      col: ((event.clientX - box.left) / box.width) * gridCols,
      row: ((event.clientY - box.top) / box.height) * gridRows,
    };
  };

  return (
    <pre
      ref={preRef}
      className="ascii-figure"
      aria-hidden="true"
      onPointerMove={handlePointerMove}
      onPointerLeave={() => {
        pointerRef.current = null;
      }}
      onClick={handleClick}
    >
      {frame}
    </pre>
  );
}
