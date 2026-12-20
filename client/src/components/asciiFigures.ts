/**
 * The figures the ASCII stage can draw.
 *
 * Split from the stage that animates them: this module answers "what does it
 * look like", the stage answers "how does it move". Every figure fills the same
 * padded grid, because the morph works by scattering one and letting the
 * springs pull the same debris into the next — which only lines up if they
 * share a coordinate space.
 */
/**
 * Body line lengths of the note, as fractions of the writable width.
 *
 * Lives here rather than beside the component that first drew it: both the
 * standalone note and the figure the stage morphs into read from this, and a
 * pure data module must not depend on a React file to hold its own shape.
 */
export const LINE_FRACTIONS = [0.86, 0.62, 0.94, 0, 0.71, 0.48, 0.88, 0.34];

/** Empty margin around a figure, in cells, so debris has somewhere to fly. */
export const PAD_ROWS = 7;
export const PAD_COLS = 14;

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
 * Luminance ramp, lightest to heaviest.
 *
 * Chosen for how the glyphs read as a mass rather than for a tidy density
 * curve: the punctuation end stays airy, the middle carries texture, and the
 * capitals at the top are solid enough to hold an edge. A ramp of pure dots
 * renders a technically accurate sphere that still looks like noise, because
 * nothing in it suggests a surface curving away.
 */
const RAMP = ' .,:;+=i)ITLH';

/** Where the ocean sits on the ramp. Airy, so it reads as ground, not object. */
const OCEAN_BAND = { from: 1, to: 5 };

/**
 * Where land sits on the ramp.
 *
 * Deliberately clear of the ocean band. Overlapping the two produces a lit sea
 * and a shaded coast that weigh the same, and the coastline stops existing.
 */
const LAND_BAND = { from: 6, to: 12 };

/** Samples per cell, used to antialias the limb and the coastlines. */
const SUB = 2;

/**
 * Ambient floor.
 *
 * Low, so the terminator actually darkens and the sphere has somewhere to go.
 * At 0.4 the darkest cell still sat nearly halfway up its band, which spent
 * the whole ramp on the lit side and flattened the figure into one heavy mass.
 * Not zero, though: the night side has to keep enough tone to show a coastline.
 */
const AMBIENT = 0.14;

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
 * Renders one frame of the globe as a grid of ramp characters.
 *
 * Each cell is sampled SUB x SUB times and averaged before a glyph is chosen,
 * which is what keeps the limb and the coastlines from stair-stepping at this
 * cell count. Character cells are about twice as tall as they are wide, so the
 * grid uses twice as many columns as rows to come out round.
 *
 * @param rows - Sphere rows; columns are derived as rows * 2.
 * @param spin - Rotation about the polar axis, in radians.
 */
export function renderGlobeGrid(rows: number, spin: number): string[][] {
  const cols = rows * 2;
  const out: string[][] = [];

  for (let i = 0; i < PAD_ROWS; i++) {
    out.push(new Array<string>(cols + PAD_COLS * 2).fill(' '));
  }

  for (let r = 0; r < rows; r++) {
    const line: string[] = new Array<string>(PAD_COLS).fill(' ');

    for (let c = 0; c < cols; c++) {
      let inside = 0;
      let landHits = 0;
      let litSum = 0;

      for (let sy = 0; sy < SUB; sy++) {
        for (let sx = 0; sx < SUB; sx++) {
          const nx = ((c + (sx + 0.5) / SUB) / cols) * 2 - 1;
          const ny = 1 - ((r + (sy + 0.5) / SUB) / rows) * 2;
          const d2 = nx * nx + ny * ny;
          if (d2 > 1) continue;
          inside++;

          const nz = Math.sqrt(1 - d2);

          // Surface normal is the unit position vector, so lighting is a dot
          // product with the fixed light, lifted by the ambient floor so the
          // night side still shows its coastlines.
          const diffuse = Math.max(0, nx * LIGHT.x + ny * LIGHT.y + nz * LIGHT.z);
          litSum += AMBIENT + (1 - AMBIENT) * diffuse;

          // Lean the sample point by the axial tilt before reading off its
          // coordinates: the lighting above stays in view space, so only the
          // geography tips over, which is exactly the effect wanted.
          const tx = nx * TILT_COS + ny * TILT_SIN;
          const ty = -nx * TILT_SIN + ny * TILT_COS;

          const lat = Math.asin(Math.max(-1, Math.min(1, ty))) * DEG;
          let lon = (Math.atan2(tx, nz) + spin) * DEG;
          lon = ((((lon + 180) % 360) + 360) % 360) - 180;
          if (isLand(lat, lon)) landHits++;
        }
      }

      if (inside === 0) {
        line.push(' ');
        continue;
      }

      const lit = litSum / inside;
      // A cell straddling a coast takes whichever side owns most of it, so the
      // outline stays crisp instead of dissolving into a dotted boundary.
      const band = landHits * 2 >= inside ? LAND_BAND : OCEAN_BAND;
      // Cells only partly covered by the disc are pulled toward the light end,
      // which softens the limb instead of ending the sphere on a hard step.
      const edge = inside / (SUB * SUB);
      const level = band.from + (band.to - band.from) * lit * edge;

      line.push(RAMP[Math.max(1, Math.round(level))] ?? RAMP[1]!);
    }

    for (let i = 0; i < PAD_COLS; i++) line.push(' ');
    out.push(line);
  }

  for (let i = 0; i < PAD_ROWS; i++) {
    out.push(new Array<string>(cols + PAD_COLS * 2).fill(' '));
  }

  return out;
}

/**
 * The note, drawn into the same padded grid the globe uses.
 *
 * Same dimensions on purpose: the morph works by scattering one figure and
 * letting the springs pull the pieces into the other, which only lines up if
 * both live in the same coordinate space.
 *
 * @param gridRows - Rows of the padded grid.
 * @param gridCols - Columns of the padded grid.
 */
export function renderNoteGrid(gridRows: number, gridCols: number): string[][] {
  const out: string[][] = [];
  for (let r = 0; r < gridRows; r++) out.push(new Array<string>(gridCols).fill(' '));

  // Proportioned off the grid rather than fixed, so the sheet stays the same
  // size relative to the globe it replaces at any row count.
  const width = Math.min(gridCols - 8, Math.round(gridCols * 0.62));
  const height = LINE_FRACTIONS.length + 4;
  const top = Math.floor((gridRows - height) / 2);
  const left = Math.floor((gridCols - width) / 2);
  const inner = width - 2;
  const pad = 3;
  const writable = inner - pad * 2;

  const put = (r: number, c: number, text: string) => {
    const row = out[r];
    if (!row) return;
    for (let i = 0; i < text.length; i++) {
      if (c + i >= 0 && c + i < gridCols) row[c + i] = text[i] as string;
    }
  };

  put(top, left, `╭${'─'.repeat(inner)}╮`);
  put(top + 1, left, `│${' '.repeat(inner)}│`);
  LINE_FRACTIONS.forEach((fraction, index) => {
    const body = '─'.repeat(Math.round(writable * fraction)).padEnd(writable, ' ');
    put(top + 2 + index, left, `│${' '.repeat(pad)}${body}${' '.repeat(pad)}│`);
  });
  put(top + 2 + LINE_FRACTIONS.length, left, `│${' '.repeat(inner)}│`);
  put(top + 3 + LINE_FRACTIONS.length, left, `╰${'─'.repeat(inner)}╯`);

  return out;
}

// ── Padlock ──
//
// Raymarched rather than drawn. The lock is defined as a signed distance
// field — a function returning how far any point in space is from the surface
// — and each cell fires a ray until it hits something. That buys the same
// things the globe gets for free: real rotation, real lighting, and a silhouette
// that is correct at every angle instead of only the one it was drawn at.

/** Longest a ray will travel before giving up. */
const MAX_DEPTH = 6;

/** Ray steps. Enough for these smooth shapes; more only costs frames. */
const MAX_STEPS = 48;

/** Distance at which a ray counts as having landed on the surface. */
const HIT_EPS = 0.004;

/** Offset used to read the surface normal by central difference. */
const NORMAL_EPS = 0.002;

/** Distance to a box with rounded corners. */
function sdRoundBox(
  px: number,
  py: number,
  pz: number,
  bx: number,
  by: number,
  bz: number,
  radius: number,
): number {
  const qx = Math.abs(px) - bx;
  const qy = Math.abs(py) - by;
  const qz = Math.abs(pz) - bz;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
  const insideDepth = Math.min(Math.max(qx, Math.max(qy, qz)), 0);
  return outside + insideDepth - radius;
}

/** Distance to a capsule running between two points. */
function sdCapsule(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  radius: number,
): number {
  const pax = px - ax,
    pay = py - ay,
    paz = pz - az;
  const bax = bx - ax,
    bay = by - ay,
    baz = bz - az;
  const denom = bax * bax + bay * bay + baz * baz;
  const raw = denom === 0 ? 0 : (pax * bax + pay * bay + paz * baz) / denom;
  const h = Math.max(0, Math.min(1, raw));
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - radius;
}

/** Distance to a torus lying in the XY plane, so its hole faces the viewer. */
function sdTorusXY(px: number, py: number, pz: number, ring: number, tube: number): number {
  return Math.hypot(Math.hypot(px, py) - ring, pz) - tube;
}

/** Shackle geometry, shared by the field and the bounds. */
const SHACKLE_RING = 0.3;
const SHACKLE_TUBE = 0.085;
const SHACKLE_Y = 0.26;
const BODY_Y = -0.34;

/**
 * Distance from a point to the padlock.
 *
 * The shackle is the upper half of a torus with two straight legs dropped from
 * its ends; the body is a rounded box; the keyhole is a capsule subtracted from
 * the front face, which is why it stays a hole rather than a painted-on mark
 * when the lock turns.
 */
function sdPadlock(px: number, py: number, pz: number): number {
  // Upper half of the torus only: max() against the cut plane trims the
  // bottom, and the legs below are separate capsules.
  const arc = Math.max(
    sdTorusXY(px, py - SHACKLE_Y, pz, SHACKLE_RING, SHACKLE_TUBE),
    SHACKLE_Y - py,
  );
  const legL = sdCapsule(
    px,
    py,
    pz,
    -SHACKLE_RING,
    SHACKLE_Y,
    0,
    -SHACKLE_RING,
    BODY_Y + 0.1,
    0,
    SHACKLE_TUBE,
  );
  const legR = sdCapsule(
    px,
    py,
    pz,
    SHACKLE_RING,
    SHACKLE_Y,
    0,
    SHACKLE_RING,
    BODY_Y + 0.1,
    0,
    SHACKLE_TUBE,
  );
  // Heavily rounded on purpose. A boxy front face has one normal across its
  // whole area, so it renders as a single flat tone no matter how good the
  // lighting is; the curvature is what gives the body a readable form.
  const body = sdRoundBox(px, py - BODY_Y, pz, 0.34, 0.2, 0.13, 0.15);

  const solid = Math.min(arc, Math.min(legL, legR), body);

  // Subtracting the keyhole rather than shading it keeps it a real hole: it
  // occludes correctly and disappears as the lock turns away.
  // Negative z is the face toward the camera: rays start at -z and march
  // forward, so a keyhole at +z would be bored into the back of the lock.
  const keyhole = sdCapsule(px, py - BODY_Y + 0.02, pz, 0, 0.09, -0.24, 0, -0.09, -0.24, 0.07);
  return Math.max(solid, -keyhole);
}

/** Surface normal by central difference on the distance field. */
function padlockNormal(px: number, py: number, pz: number): [number, number, number] {
  const e = NORMAL_EPS;
  const nx = sdPadlock(px + e, py, pz) - sdPadlock(px - e, py, pz);
  const ny = sdPadlock(px, py + e, pz) - sdPadlock(px, py - e, pz);
  const nz = sdPadlock(px, py, pz + e) - sdPadlock(px, py, pz - e);
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Renders the padlock into the same padded grid the other figures use.
 *
 * @param rows - Figure rows; columns are derived as rows * 2.
 * @param spin - Rotation about the vertical axis, in radians.
 */
export function renderLockGrid(rows: number, spin: number): string[][] {
  const cols = rows * 2;
  const out: string[][] = [];
  for (let i = 0; i < PAD_ROWS; i++) {
    out.push(new Array<string>(cols + PAD_COLS * 2).fill(' '));
  }

  const cosS = Math.cos(spin);
  const sinS = Math.sin(spin);
  // Orthographic: every ray runs straight down +z. Perspective would make the
  // lock's near face balloon at this size for no gain in legibility.
  //
  // The scale is the half-extent of the view in object units, so smaller means
  // the lock fills more of the frame.
  const scale = 0.85;

  for (let r = 0; r < rows; r++) {
    const line: string[] = new Array<string>(PAD_COLS).fill(' ');

    for (let c = 0; c < cols; c++) {
      const u = (((c + 0.5) / cols) * 2 - 1) * scale;
      const v = (1 - ((r + 0.5) / rows) * 2) * scale;

      let t = 0;
      let hit = false;
      let hx = 0,
        hy = 0,
        hz = 0;

      for (let step = 0; step < MAX_STEPS; step++) {
        const wx = u;
        const wy = v;
        const wz = -MAX_DEPTH / 2 + t;
        // Rotate the sample into object space rather than rotating the model,
        // which keeps the field itself constant.
        const ox = wx * cosS - wz * sinS;
        const oz = wx * sinS + wz * cosS;

        const d = sdPadlock(ox, wy, oz);
        if (d < HIT_EPS) {
          hit = true;
          hx = ox;
          hy = wy;
          hz = oz;
          break;
        }
        t += d;
        if (t > MAX_DEPTH) break;
      }

      if (!hit) {
        line.push(' ');
        continue;
      }

      const [nx, ny, nz] = padlockNormal(hx, hy, hz);
      // Same light as the globe, so the two figures look lit by one lamp.
      const diffuse = Math.max(0, nx * LIGHT.x + ny * LIGHT.y - nz * LIGHT.z);
      const lit = AMBIENT + (1 - AMBIENT) * diffuse;
      const level = LAND_BAND.from + (LAND_BAND.to - LAND_BAND.from) * lit;
      line.push(RAMP[Math.max(1, Math.round(level))] ?? RAMP[1]!);
    }

    for (let i = 0; i < PAD_COLS; i++) line.push(' ');
    out.push(line);
  }

  for (let i = 0; i < PAD_ROWS; i++) {
    out.push(new Array<string>(cols + PAD_COLS * 2).fill(' '));
  }

  return out;
}
