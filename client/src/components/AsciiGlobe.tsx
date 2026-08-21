import { useEffect, useRef, useState } from 'react';

/**
 * A rotating ASCII globe.
 *
 * Every frame is computed rather than played back: each character cell is
 * unprojected onto a sphere, rotated about the polar axis, tested against a
 * coarse landmass map, and shaded by a light fixed in view space — so the
 * surface turns under a stationary sun, the way the real thing does.
 *
 * Character cells are about twice as tall as they are wide, so the grid uses
 * twice as many columns as rows to come out round.
 */

/** Rough landmass boxes in degrees. Blocky on purpose — it reads at 11 rows. */
interface Region {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

const LAND: Region[] = [
  // North America
  { latMin: 50, latMax: 72, lonMin: -168, lonMax: -60 },
  { latMin: 33, latMax: 50, lonMin: -125, lonMax: -70 },
  { latMin: 22, latMax: 33, lonMin: -112, lonMax: -80 },
  { latMin: 8, latMax: 22, lonMin: -92, lonMax: -77 },
  // Greenland
  { latMin: 62, latMax: 82, lonMin: -55, lonMax: -20 },
  // South America
  { latMin: -5, latMax: 12, lonMin: -80, lonMax: -50 },
  { latMin: -23, latMax: -5, lonMin: -78, lonMax: -35 },
  { latMin: -40, latMax: -23, lonMin: -73, lonMax: -47 },
  { latMin: -55, latMax: -40, lonMin: -75, lonMax: -62 },
  // Europe
  { latMin: 40, latMax: 71, lonMin: -10, lonMax: 40 },
  { latMin: 36, latMax: 45, lonMin: -9, lonMax: 28 },
  // Africa
  { latMin: 12, latMax: 37, lonMin: -17, lonMax: 33 },
  { latMin: -5, latMax: 12, lonMin: -15, lonMax: 45 },
  { latMin: -18, latMax: -5, lonMin: 11, lonMax: 40 },
  { latMin: -35, latMax: -18, lonMin: 14, lonMax: 34 },
  // Asia
  { latMin: 45, latMax: 76, lonMin: 40, lonMax: 180 },
  { latMin: 28, latMax: 45, lonMin: 35, lonMax: 145 },
  { latMin: 8, latMax: 28, lonMin: 44, lonMax: 122 },
  { latMin: -10, latMax: 8, lonMin: 96, lonMax: 141 },
  // Australia and New Zealand
  { latMin: -39, latMax: -11, lonMin: 113, lonMax: 154 },
  { latMin: -47, latMax: -34, lonMin: 166, lonMax: 179 },
  // Antarctica
  { latMin: -90, latMax: -70, lonMin: -180, lonMax: 180 },
];

/**
 * Ocean glyphs, dimmest to brightest.
 *
 * Deliberately starts at '.' and not at a space: a blank would let the unlit
 * limb dissolve into the page and the globe would stop reading as a sphere.
 */
const OCEAN = '.:-';
/**
 * Land glyphs, dimmest to brightest.
 *
 * There is a deliberate density gap between the heaviest ocean glyph and the
 * lightest land one. Overlapping the two ramps makes a lit ocean and a shaded
 * coast weigh the same, and the coastline stops being visible at all.
 */
const LAND_RAMP = '*#%@';

/**
 * Ambient floor. Without it the night side clamps to a single glyph and the
 * continents there disappear entirely.
 */
const AMBIENT = 0.4;

/**
 * Light direction in view space: mostly from the left, slightly above, tilted
 * toward the viewer. Weighting x over y puts the terminator roughly vertical,
 * which is what makes the rotation legible.
 */
const LIGHT = (() => {
  const [x, y, z] = [-0.62, 0.3, 0.72];
  const len = Math.hypot(x, y, z);
  return { x: x / len, y: y / len, z: z / len };
})();

const DEG = 180 / Math.PI;

/** Earth's axial tilt. Leaning the poles is most of what sells it as Earth. */
const TILT = 23.4 / DEG;
const TILT_COS = Math.cos(TILT);
const TILT_SIN = Math.sin(TILT);

function isLand(lat: number, lon: number): boolean {
  for (const r of LAND) {
    if (lat >= r.latMin && lat <= r.latMax && lon >= r.lonMin && lon <= r.lonMax) return true;
  }
  return false;
}

/**
 * Renders one frame of the globe as newline-separated rows.
 *
 * @param rows - Character rows; columns are derived as rows * 2
 * @param spin - Rotation about the polar axis, in radians
 */
function renderGlobe(rows: number, spin: number): string {
  const cols = rows * 2;
  const out: string[] = [];

  for (let r = 0; r < rows; r++) {
    // +1 at the top so latitude runs north to south.
    const ny = 1 - ((r + 0.5) / rows) * 2;
    let line = '';

    for (let c = 0; c < cols; c++) {
      const nx = ((c + 0.5) / cols) * 2 - 1;
      const d2 = nx * nx + ny * ny;
      if (d2 > 1) {
        line += ' ';
        continue;
      }

      const nz = Math.sqrt(1 - d2);

      // Surface normal is the unit position vector, so lighting is a dot
      // product with the fixed light, lifted by the ambient floor so the night
      // side still shows its coastlines.
      const diffuse = Math.max(0, nx * LIGHT.x + ny * LIGHT.y + nz * LIGHT.z);
      const lit = AMBIENT + (1 - AMBIENT) * diffuse;

      // Lean the sample point by the axial tilt before reading off its
      // coordinates: the lighting above stays in view space, so only the
      // geography tips over, which is exactly the effect wanted.
      const tx = nx * TILT_COS + ny * TILT_SIN;
      const ty = -nx * TILT_SIN + ny * TILT_COS;

      const lat = Math.asin(Math.max(-1, Math.min(1, ty))) * DEG;
      // Rotating the sample point rather than the geometry is what makes the
      // surface spin while the light stays put.
      let lon = (Math.atan2(tx, nz) + spin) * DEG;
      lon = ((lon + 180) % 360 + 360) % 360 - 180;

      if (isLand(lat, lon)) {
        const i = Math.round(lit * (LAND_RAMP.length - 1));
        line += LAND_RAMP[i] ?? LAND_RAMP[0];
      } else {
        const i = Math.round(lit * (OCEAN.length - 1));
        line += OCEAN[i] ?? OCEAN[0];
      }
    }
    out.push(line);
  }

  return out.join('\n');
}

interface Props {
  /** Character rows. Columns are twice this. */
  rows?: number;
  /** Radians per second. One full turn takes 2π / speed seconds. */
  speed?: number;
}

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

export function AsciiGlobe({ rows = 13, speed = 0.55 }: Props) {
  // Resolved once during the initial render rather than corrected afterwards
  // in an effect, so reduced-motion viewers never see a frame they did not ask
  // for and the component never sets state from an effect body.
  const [frame, setFrame] = useState(() =>
    renderGlobe(rows, prefersReducedMotion() ? STILL_SPIN : 0)
  );
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (prefersReducedMotion()) return;

    // ASCII at 60fps just shimmers. Stepping at ~14fps keeps the glyph
    // transitions legible and costs almost nothing.
    const stepMs = 1000 / 14;
    let last = 0;
    let spin = 0;

    const tick = (now: number) => {
      rafRef.current = requestAnimationFrame(tick);
      if (last === 0) last = now;
      const dt = now - last;
      if (dt < stepMs) return;
      last = now;
      spin = (spin + speed * (dt / 1000)) % (Math.PI * 2);
      setFrame(renderGlobe(rows, spin));
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [rows, speed]);

  return (
    <pre className="ascii-globe" aria-hidden="true">{frame}</pre>
  );
}
