// Teacup Kitten — "One More Sip of Cute"
// A zero-dependency Node program that paints a kitten in a teacup with its own
// software rasterizer (signed-distance shapes, soft edges, layered fur strokes)
// and writes the picture as a PNG with its own hand-written encoder
// (PNG signature, IHDR / IDAT / IEND chunks, CRC-32, zlib via node:zlib).
//
// The grader runs:  node main.ts        (node22 type stripping)
// The program writes:  $OUTPUT_DIR/entry.png   (default /output/entry.png)
// Deterministic: every random choice comes from a seeded PRNG, so two runs
// produce byte-identical files.

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

// ---------------------------------------------------------------------------
// Deterministic random numbers (mulberry32). No Date, no Math.random.
// ---------------------------------------------------------------------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261202);

// ---------------------------------------------------------------------------
// Canvas: a float RGB buffer (0..255 per channel), alpha-over compositing.
// ---------------------------------------------------------------------------
const W = 1024;
const H = 1024;
const buf = new Float32Array(W * H * 3);

type RGB = [number, number, number];

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function sstep(a: number, b: number, t: number): number {
  const x = clamp((t - a) / (b - a), 0, 1);
  return x * x * (3 - 2 * x);
}
function mix3(a: RGB, b: RGB, t: number): RGB {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function shade(c: RGB, f: number): RGB {
  return [clamp(c[0] * f, 0, 255), clamp(c[1] * f, 0, 255), clamp(c[2] * f, 0, 255)];
}

/** Alpha-over blend of colour c at pixel (x, y). */
function put(x: number, y: number, c: RGB, a: number): void {
  if (x < 0 || y < 0 || x >= W || y >= H || a <= 0) return;
  const i = (y * W + x) * 3;
  const ia = 1 - a;
  buf[i] = buf[i] * ia + c[0] * a;
  buf[i + 1] = buf[i + 1] * ia + c[1] * a;
  buf[i + 2] = buf[i + 2] * ia + c[2] * a;
}

// ---------------------------------------------------------------------------
// Signed-distance helpers. Each shape rasterizes only its own bounding box
// and turns the signed distance into a soft alpha with smoothstep.
// ---------------------------------------------------------------------------
function sdCircle(px: number, py: number, cx: number, cy: number, r: number): number {
  return Math.hypot(px - cx, py - cy) - r;
}

/** Approximate ellipse SDF (exact enough for soft-edged painting). */
function sdEllipse(px: number, py: number, cx: number, cy: number, rx: number, ry: number): number {
  const dx = (px - cx) / rx;
  const dy = (py - cy) / ry;
  const k = Math.hypot(dx, dy);
  if (k === 0) return -Math.min(rx, ry);
  return (k - 1) * Math.min(rx, ry);
}

function sdRoundBox(px: number, py: number, x0: number, y0: number, x1: number, y1: number, r: number): number {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2 - r;
  const hy = (y1 - y0) / 2 - r;
  const qx = Math.abs(px - cx) - hx;
  const qy = Math.abs(py - cy) - hy;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Distance from point to segment (px,py)-(ax,ay)-(bx,by), minus radius. */
function sdCapsule(px: number, py: number, ax: number, ay: number, bx: number, by: number, r: number): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h) - r;
}

/** Rounded triangle SDF (Inigo Quilez's formulation). */
function sdTriangle(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number, r: number): number {
  // Signed distance to the triangle, then subtract the corner radius.
  const d1 = sdSeg(px, py, ax, ay, bx, by);
  const d2 = sdSeg(px, py, bx, by, cx, cy);
  const d3 = sdSeg(px, py, cx, cy, ax, ay);
  // Inside test via barycentric sign.
  const s = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const s2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const s3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  const inside = (s >= 0 && s2 >= 0 && s3 >= 0) || (s <= 0 && s2 <= 0 && s3 <= 0);
  const d = Math.min(d1, d2, d3);
  return inside ? -d - r * 0.0 : d - r;
}
function sdSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

/** Convex polygon SDF (max of outward half-plane distances). */
function sdConvexPoly(px: number, py: number, v: Array<[number, number]>): number {
  let d = -Infinity;
  const n = v.length;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = v[i];
    const [bx, by] = v[(i + 1) % n];
    const ex = bx - ax;
    const ey = by - ay;
    const len = Math.hypot(ex, ey);
    // Outward normal (vertices are clockwise in screen space, y down).
    const nx = ey / len;
    const ny = -ex / len;
    const dd = (px - ax) * nx + (py - ay) * ny;
    if (dd > d) d = dd;
  }
  return d;
}

/** Inset a clockwise convex polygon by r (offset every edge inward, intersect). */
function insetConvexPoly(v: Array<[number, number]>, r: number): Array<[number, number]> {
  const n = v.length;
  // Offset lines: each edge moved inward by r along its outward normal.
  type Line = { a: number; b: number; c: number }; // a*x + b*y + c = 0, (a,b) unit outward normal
  const lines: Line[] = [];
  for (let i = 0; i < n; i++) {
    const [ax, ay] = v[i];
    const [bx, by] = v[(i + 1) % n];
    const ex = bx - ax;
    const ey = by - ay;
    const len = Math.hypot(ex, ey);
    const nx = ey / len;
    const ny = -ex / len;
    lines.push({ a: nx, b: ny, c: -(nx * ax + ny * ay) - r });
  }
  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const l1 = lines[(i - 1 + n) % n];
    const l2 = lines[i];
    const det = l1.a * l2.b - l2.a * l1.b;
    const x = (l1.b * l2.c - l2.b * l1.c) / det;
    const y = (l2.a * l1.c - l1.a * l2.c) / det;
    out.push([x, y]);
  }
  return out;
}

/** Rounded convex polygon: inset core polygon + radius. */
function sdRoundedPoly(px: number, py: number, core: Array<[number, number]>, r: number): number {
  return sdConvexPoly(px, py, core) - r;
}

// ---------------------------------------------------------------------------
// Shape painters. `feather` is the soft-edge width in pixels.
// ---------------------------------------------------------------------------
function disc(cx: number, cy: number, r: number, c: RGB, a: number, feather = 1.5): void {
  const x0 = Math.max(0, Math.floor(cx - r - feather - 1));
  const x1 = Math.min(W - 1, Math.ceil(cx + r + feather + 1));
  const y0 = Math.max(0, Math.floor(cy - r - feather - 1));
  const y1 = Math.min(H - 1, Math.ceil(cy + r + feather + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = sdCircle(x + 0.5, y + 0.5, cx, cy, r);
      const al = a * (1 - sstep(-feather, feather, d));
      if (al > 0.003) put(x, y, c, al);
    }
  }
}

function ellipse(cx: number, cy: number, rx: number, ry: number, c: RGB, a: number, feather = 1.5): void {
  const x0 = Math.max(0, Math.floor(cx - rx - feather - 1));
  const x1 = Math.min(W - 1, Math.ceil(cx + rx + feather + 1));
  const y0 = Math.max(0, Math.floor(cy - ry - feather - 1));
  const y1 = Math.min(H - 1, Math.ceil(cy + ry + feather + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = sdEllipse(x + 0.5, y + 0.5, cx, cy, rx, ry);
      const al = a * (1 - sstep(-feather, feather, d));
      if (al > 0.003) put(x, y, c, al);
    }
  }
}

/** Ellipse with a radial tint: colour lerps toward `edge` at the rim. */
function ellipseShaded(cx: number, cy: number, rx: number, ry: number, c: RGB, edge: RGB, a: number, feather = 1.5): void {
  const x0 = Math.max(0, Math.floor(cx - rx - feather - 1));
  const x1 = Math.min(W - 1, Math.ceil(cx + rx + feather + 1));
  const y0 = Math.max(0, Math.floor(cy - ry - feather - 1));
  const y1 = Math.min(H - 1, Math.ceil(cy + ry + feather + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const d = sdEllipse(px, py, cx, cy, rx, ry);
      const al = a * (1 - sstep(-feather, feather, d));
      if (al <= 0.003) continue;
      const k = clamp(Math.hypot((px - cx) / rx, (py - cy) / ry), 0, 1);
      const t = sstep(0.55, 1.0, k);
      put(x, y, mix3(c, edge, t), al);
    }
  }
}

function rbox(x0: number, y0: number, x1: number, y1: number, r: number, c: RGB, a: number, feather = 1.5): void {
  const bx0 = Math.max(0, Math.floor(x0 - feather - 1));
  const bx1 = Math.min(W - 1, Math.ceil(x1 + feather + 1));
  const by0 = Math.max(0, Math.floor(y0 - feather - 1));
  const by1 = Math.min(H - 1, Math.ceil(y1 + feather + 1));
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      const d = sdRoundBox(x + 0.5, y + 0.5, x0, y0, x1, y1, r);
      const al = a * (1 - sstep(-feather, feather, d));
      if (al > 0.003) put(x, y, c, al);
    }
  }
}

/** Thick soft line segment (a capsule). */
function stroke(ax: number, ay: number, bx: number, by: number, w: number, c: RGB, a: number, feather = 1.5): void {
  const r = w / 2;
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - r - feather - 1));
  const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + r + feather + 1));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by) - r - feather - 1));
  const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by) + r + feather + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = sdCapsule(x + 0.5, y + 0.5, ax, ay, bx, by, r);
      const al = a * (1 - sstep(-feather, feather, d));
      if (al > 0.003) put(x, y, c, al);
    }
  }
}

/** Polyline of soft capsules. */
function polyline(pts: Array<[number, number]>, w: number, c: RGB, a: number, feather = 1.5): void {
  for (let i = 0; i + 1 < pts.length; i++) {
    stroke(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], w, c, a, feather);
  }
}

/** Rounded triangle (ears, nose). */
function triangle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, r: number, c: RGB, a: number, feather = 1.5): void {
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - r - feather - 1));
  const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx) + r + feather + 1));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - r - feather - 1));
  const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy) + r + feather + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = sdTriangle(x + 0.5, y + 0.5, ax, ay, bx, by, cx, cy, r);
      const al = a * (1 - sstep(-feather, feather, d));
      if (al > 0.003) put(x, y, c, al);
    }
  }
}

/** Filled heart from two discs + a downward triangle (smooth union). */
function heart(cx: number, cy: number, s: number, c: RGB, a: number, feather = 1.5): void {
  const r = s * 0.52;
  const x0 = Math.max(0, Math.floor(cx - s - feather - 1));
  const x1 = Math.min(W - 1, Math.ceil(cx + s + feather + 1));
  const y0 = Math.max(0, Math.floor(cy - s * 0.9 - feather - 1));
  const y1 = Math.min(H - 1, Math.ceil(cy + s - feather + 1));
  const lx = cx - r * 0.55;
  const rx = cx + r * 0.55;
  const ty = cy - r * 0.35;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const d1 = sdCircle(px, py, lx, ty, r);
      const d2 = sdCircle(px, py, rx, ty, r);
      const d3 = sdTriangle(px, py, lx - r * 0.9, ty + r * 0.4, rx + r * 0.9, ty + r * 0.4, cx, cy + s * 0.95, 4);
      const d = Math.min(d1, d2, d3);
      const al = a * (1 - sstep(-feather, feather, d));
      if (al > 0.003) put(x, y, c, al);
    }
  }
}

/** Heart outline from the classic parametric heart curve. */
function heartOutline(cx: number, cy: number, s: number, w: number, c: RGB, a: number): void {
  const pts: Array<[number, number]> = [];
  const N = 90;
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * Math.PI * 2;
    const hx = 16 * Math.pow(Math.sin(t), 3);
    const hy = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
    pts.push([cx + (hx / 16) * s, cy + (hy / 16) * s]);
  }
  polyline(pts, w, c, a, 2.5);
}

// ---------------------------------------------------------------------------
// Palette — warm morning light, cream kitten, ginger patches, dusty-rose cup.
// ---------------------------------------------------------------------------
const CREAM: RGB = [253, 243, 227];
const CREAM_SHADE: RGB = [238, 214, 180];
const GINGER: RGB = [233, 164, 94];
const GINGER_DEEP: RGB = [214, 138, 66];
const PINK: RGB = [232, 143, 143];
const PINK_SOFT: RGB = [244, 178, 172];
const CUP: RGB = [208, 127, 102];
const CUP_DARK: RGB = [178, 98, 76];
const CUP_LIGHT: RGB = [226, 158, 132];
const TEA: RGB = [122, 74, 40];
const TEA_LIGHT: RGB = [158, 104, 58];
const WOOD: RGB = [192, 138, 84];
const WOOD_DARK: RGB = [150, 102, 58];
const SAUCER: RGB = [246, 233, 210];
const AMBER: RGB = [201, 123, 30];
const AMBER_DARK: RGB = [146, 84, 16];
const PUPIL: RGB = [36, 23, 8];
const WHITE: RGB = [255, 255, 255];
const STEAM: RGB = [255, 250, 242];

// ---------------------------------------------------------------------------
// Scene painting, back to front.
// ---------------------------------------------------------------------------
function paintBackground(): void {
  // Vertical warm gradient + a soft window glow from the top-left.
  const top: RGB = [251, 233, 203];
  const mid: RGB = [244, 209, 164];
  const bot: RGB = [238, 192, 146];
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    const base = t < 0.55 ? mix3(top, mid, t / 0.55) : mix3(mid, bot, (t - 0.55) / 0.45);
    for (let x = 0; x < W; x++) {
      // Window glow centred top-left.
      const gd = Math.hypot(x - 300, y - 170) / 560;
      const glow = Math.max(0, 1 - gd) * 0.30;
      const i = (y * W + x) * 3;
      buf[i] = lerp(base[0], 255, glow);
      buf[i + 1] = lerp(base[1], 248, glow);
      buf[i + 2] = lerp(base[2], 232, glow);
    }
  }
  // A faint diagonal shaft of morning light.
  for (let y = 0; y < 760; y++) {
    for (let x = 0; x < W; x++) {
      const band = (x - y * 0.55) / 300; // 0..1 across the shaft
      const a = 0.05 * (1 - sstep(0.15, 0.85, Math.abs(band - 0.5) * 2));
      if (a > 0.001) put(x, y, [255, 246, 224], a);
    }
  }
}

function paintBokeh(): void {
  const cols: RGB[] = [[255, 217, 138], [255, 179, 138], [255, 255, 255], [247, 168, 160], [255, 205, 120]];
  for (let i = 0; i < 26; i++) {
    const x = 40 + rand() * 944;
    const y = 40 + rand() * 640;
    const r = 12 + rand() * 46;
    const c = cols[Math.floor(rand() * cols.length)];
    disc(x, y, r, c, 0.08 + rand() * 0.10, r * 0.55);
  }
}

function paintTable(): void {
  // Warm wooden table across the bottom.
  for (let y = 828; y < H; y++) {
    const t = (y - 828) / (H - 828);
    const c = mix3(WOOD, WOOD_DARK, t);
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      buf[i] = c[0];
      buf[i + 1] = c[1];
      buf[i + 2] = c[2];
    }
  }
  // Soft shadow line where the table meets the wall.
  for (let y = 828; y < 848; y++) {
    const a = 0.10 * (1 - (y - 828) / 20);
    for (let x = 0; x < W; x++) put(x, y, [120, 70, 40], a);
  }
  // Two faint wood-grain streaks.
  for (let i = 0; i < 2; i++) {
    const y = 900 + i * 62 + rand() * 10;
    polyline([[0, y], [300, y + 6], [640, y - 4], [1024, y + 5]], 3, [120, 78, 42], 0.10, 2.5);
  }
}

function paintSaucerAndSpoon(): void {
  // Soft shadow under the saucer.
  ellipse(512, 884, 336, 52, [90, 50, 28], 0.20, 18);
  // Saucer body.
  ellipseShaded(512, 868, 330, 58, SAUCER, [226, 200, 164], 1, 2);
  // Saucer rim ring.
  ellipse(512, 868, 300, 46, [255, 248, 232], 0.55, 2);
  ellipse(512, 868, 288, 40, [214, 184, 146], 0.35, 2);
  // A little spoon resting on the saucer, right side.
  stroke(806, 838, 884, 902, 13, [203, 186, 158], 0.95, 2);
  ellipse(892, 910, 26, 18, [216, 200, 172], 0.95, 2);
  ellipse(892, 910, 18, 11, [232, 218, 192], 0.9, 2);
}

function paintCup(): void {
  // Handle: an arc whose ends dive INTO the cup body (drawn first, so the
  // body overlaps them) — never floating free of the cup.
  const arc: Array<[number, number]> = [];
  for (let i = 0; i <= 24; i++) {
    const a = (-105 + (210 * i) / 24) * (Math.PI / 180);
    arc.push([748 + 72 * Math.cos(a), 725 + 72 * Math.sin(a)]);
  }
  polyline(arc, 27, CUP, 1, 2);
  polyline(arc, 27, CUP_DARK, 0.25, 2);
  // A thin highlight along the handle's outer edge (r 84 hugs the outer rim
  // of the 27-wide stroke centred on r 72); its ends tuck into the cup.
  const arc2: Array<[number, number]> = [];
  for (let i = 0; i <= 24; i++) {
    const a = (-95 + (190 * i) / 24) * (Math.PI / 180);
    arc2.push([748 + 84 * Math.cos(a), 725 + 84 * Math.sin(a)]);
  }
  polyline(arc2, 5, CUP_LIGHT, 0.7, 2);

  // Cup body: a rounded trapezoid (convex polygon, corners rounded).
  // A clear taper so it reads as a teacup, not a box.
  const outer: Array<[number, number]> = [[246, 596], [778, 596], [690, 852], [334, 852]];
  const core = insetConvexPoly(outer, 58);
  const x0 = 240;
  const x1 = 784;
  const y0 = 590;
  const y1 = 858;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const d = sdRoundedPoly(px, py, core, 58);
      const al = 1 - sstep(-2, 2, d);
      if (al <= 0.003) continue;
      // Vertical shading: lighter at the top, deeper toward the foot.
      const t = clamp((py - 596) / 256, 0, 1);
      let c = mix3(CUP_LIGHT, CUP, sstep(0, 0.45, t));
      c = mix3(c, CUP_DARK, sstep(0.55, 1, t));
      // Warm light from the left, soft shadow on the right.
      const side = sstep(0.15, 0.95, (px - 246) / 532);
      c = mix3(shade(c, 1.10), shade(c, 0.86), side);
      put(x, y, c, al);
    }
  }
  // A soft shaft of light down the cup's left side, following its taper.
  stroke(268, 620, 340, 830, 22, [255, 220, 190], 0.16, 9);
  // A small cream heart decal on the cup's front.
  heart(512, 748, 44, [250, 240, 220], 0.95, 2);
  heart(512, 748, 44, CUP, 0.12, 2);

  // Rim: outer ring, then the tea surface.
  ellipse(512, 596, 268, 42, [250, 240, 220], 1, 2);
  ellipse(512, 596, 252, 35, TEA, 1, 2);
  // Tea highlight: a soft crescent where the light hits.
  ellipse(452, 588, 120, 16, TEA_LIGHT, 0.55, 6);
  ellipse(452, 586, 70, 9, [190, 138, 84], 0.5, 5);
}

function paintSteam(): void {
  // Three wavy wisps rising from the tea, drawn before the kitten so the
  // head hides their lower part; they curl up into a heart above the ears.
  const wisps: Array<{ cx: number; ph: number; amp: number }> = [
    { cx: 442, ph: 0.0, amp: 24 },
    { cx: 512, ph: 1.4, amp: 18 },
    { cx: 582, ph: 2.6, amp: 24 },
  ];
  for (const w of wisps) {
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= 40; i++) {
      const t = i / 40;
      const y = 592 - t * 405;
      // The wisps drift toward the heart above the kitten as they rise.
      const cx = lerp(w.cx, 512, t * 0.55);
      const x = cx + Math.sin(t * 5.4 + w.ph) * w.amp * (0.4 + t);
      pts.push([x, y]);
    }
    polyline(pts, 30, STEAM, 0.14, 10);
    polyline(pts, 12, STEAM, 0.22, 6);
  }
  // The steam curls into a little heart above the kitten.
  heartOutline(512, 168, 62, 11, STEAM, 0.55);
  heart(566, 216, 17, STEAM, 0.5, 2);
}

// ---------------------------------------------------------------------------
// The kitten.
// ---------------------------------------------------------------------------
const HEAD_CX = 512;
const HEAD_CY = 478;
const HEAD_RX = 198;
const HEAD_RY = 182;

function paintEars(): void {
  // Left ear (ginger-tipped) and right ear, upright and alert.
  triangle(330, 402, 452, 392, 392, 262, 20, CREAM, 1, 2.5);
  triangle(572, 392, 694, 402, 632, 262, 20, CREAM, 1, 2.5);
  // Inner ears, soft pink.
  triangle(352, 388, 434, 382, 394, 296, 14, PINK_SOFT, 0.95, 2.5);
  triangle(590, 382, 672, 388, 630, 296, 14, PINK_SOFT, 0.95, 2.5);
  // Ginger wash over the left ear.
  triangle(336, 398, 448, 390, 394, 268, 18, GINGER, 0.85, 6);
  triangle(356, 384, 430, 380, 396, 302, 12, PINK_SOFT, 0.8, 4);
}

function paintHead(): void {
  ellipseShaded(HEAD_CX, HEAD_CY, HEAD_RX, HEAD_RY, CREAM, CREAM_SHADE, 1, 2.5);
  // Ginger patch sweeping over the left eye and cheek.
  ellipse(414, 408, 96, 82, GINGER, 0.95, 22);
  ellipse(404, 392, 62, 52, GINGER_DEEP, 0.5, 18);
  // A small ginger patch on the right cheek edge.
  ellipse(692, 452, 42, 58, GINGER, 0.85, 16);
  // Warm light on the left cheek, soft shadow on the right edge.
  ellipse(392, 520, 90, 110, [255, 246, 220], 0.22, 30);
  ellipse(676, 500, 60, 120, [214, 178, 138], 0.16, 30);
}

function paintEye(cx: number, cy: number): void {
  // Big round eye: white, amber iris, dark pupil, two catchlights.
  ellipse(cx, cy, 54, 62, WHITE, 1, 2);
  ellipse(cx, cy + 2, 38, 44, AMBER, 1, 2);
  ellipse(cx, cy + 2, 38, 44, AMBER_DARK, 0.25, 8);
  ellipse(cx, cy + 2, 19, 25, PUPIL, 1, 2);
  // Catchlights: one big, one small — the "melt" factor.
  disc(cx - 13, cy - 15, 11, WHITE, 0.98, 2);
  disc(cx + 11, cy + 13, 5, WHITE, 0.9, 1.5);
  // Upper lid shadow: a soft arc over the top of the eye.
  const arc: Array<[number, number]> = [];
  for (let i = 0; i <= 16; i++) {
    const a = Math.PI * (1.05 + (0.9 * i) / 16);
    arc.push([cx + 52 * Math.cos(a), cy + 60 * Math.sin(a)]);
  }
  polyline(arc, 4, [176, 128, 92], 0.20, 2.5);
}

function paintFace(): void {
  paintEye(430, 470);
  paintEye(594, 470);
  // Muzzle: two soft light puffs under the nose.
  ellipse(478, 566, 44, 30, [255, 250, 238], 0.55, 14);
  ellipse(546, 566, 44, 30, [255, 250, 238], 0.55, 14);
  // Blush.
  ellipse(404, 566, 36, 18, PINK, 0.30, 12);
  ellipse(620, 566, 36, 18, PINK, 0.30, 12);
  // Nose: a small rounded pink triangle, point down.
  triangle(492, 530, 532, 530, 512, 556, 9, PINK, 1, 2);
  disc(504, 536, 4, [255, 200, 200], 0.8, 1.5);
  // Mouth: a tiny "w" under the nose.
  polyline([[512, 558], [500, 572], [488, 574]], 4, [176, 106, 90], 0.8, 1.5);
  polyline([[512, 558], [524, 572], [536, 574]], 4, [176, 106, 90], 0.8, 1.5);
  // Whiskers: three fine curved lines each side.
  const whiskL: Array<Array<[number, number]>> = [
    [[428, 548], [360, 532], [296, 516]],
    [[428, 560], [356, 556], [290, 556]],
    [[430, 572], [362, 584], [300, 598]],
  ];
  const whiskR: Array<Array<[number, number]>> = [
    [[596, 548], [664, 532], [728, 516]],
    [[596, 560], [668, 556], [734, 556]],
    [[594, 572], [662, 584], [724, 598]],
  ];
  for (const w of [...whiskL, ...whiskR]) polyline(w, 3, [255, 250, 240], 0.55, 1.5);
}

/** Fluffy fur: short strokes ringing the head's outline. */
function paintFur(): void {
  const cols: RGB[] = [CREAM, [247, 232, 204], [240, 222, 190], GINGER, [236, 176, 110]];
  for (let i = 0; i < 380; i++) {
    const a = rand() * Math.PI * 2;
    const nx = Math.cos(a);
    const ny = Math.sin(a);
    // Skip the bottom of the head (it tucks into the cup).
    if (ny > 0.55) continue;
    const rr = 0.95 + rand() * 0.04;
    const x = HEAD_CX + nx * HEAD_RX * rr;
    const y = HEAD_CY + ny * HEAD_RY * rr;
    const len = 6 + rand() * 6;
    const spread = (rand() - 0.5) * 0.5;
    const ex = x + (nx * Math.cos(spread) - ny * Math.sin(spread)) * len;
    const ey = y + (nx * Math.sin(spread) + ny * Math.cos(spread)) * len;
    // Ginger strokes where the patch is (left side).
    const ginger = nx < -0.25 && ny < 0.35;
    const c = ginger ? cols[3 + Math.floor(rand() * 2)] : cols[Math.floor(rand() * 3)];
    stroke(x, y, ex, ey, 2.5, c, 0.30 + rand() * 0.18, 1.2);
  }
  // Forehead tuft between the ears, hugging the top edge of the head.
  for (let i = 0; i < 14; i++) {
    const x = 492 + rand() * 40;
    const y = 302 + rand() * 12;
    const len = 5 + rand() * 5;
    stroke(x, y, x + (rand() - 0.5) * 6, y - len, 2.5, CREAM, 0.4, 1.2);
  }
  // Ear tufts.
  for (let i = 0; i < 10; i++) {
    const x = 360 + rand() * 64;
    const y = 336 + rand() * 30;
    stroke(x, y, x + (rand() - 0.5) * 5, y - 6 - rand() * 5, 2.5, CREAM, 0.4, 1.2);
    const x2 = 600 + rand() * 64;
    stroke(x2, y, x2 + (rand() - 0.5) * 5, y - 6 - rand() * 5, 2.5, CREAM, 0.4, 1.2);
  }
}

function paintPaws(): void {
  // Chest fur peeking over the rim between the paws.
  for (let i = 0; i < 5; i++) {
    const x = 452 + i * 30;
    disc(x, 606, 26, CREAM, 1, 3);
  }
  disc(512, 600, 30, CREAM, 1, 3);
  // Two little paws draped over the cup's rim.
  rbox(352, 588, 428, 652, 26, CREAM, 1, 2.5);
  rbox(596, 588, 672, 652, 26, CREAM, 1, 2.5);
  // Paw shading + toe lines.
  ellipse(390, 646, 34, 12, CREAM_SHADE, 0.6, 6);
  ellipse(634, 646, 34, 12, CREAM_SHADE, 0.6, 6);
  for (const px of [372, 390, 408]) {
    stroke(px, 622, px, 646, 3, [214, 178, 138], 0.55, 1.2);
  }
  for (const px of [616, 634, 652]) {
    stroke(px, 622, px, 646, 3, [214, 178, 138], 0.55, 1.2);
  }
  // Soft shadow of the paws on the cup.
  ellipse(390, 664, 44, 12, [120, 60, 40], 0.16, 8);
  ellipse(634, 664, 44, 12, [120, 60, 40], 0.16, 8);
}

function paintVignette(): void {
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = Math.hypot(x - 512, y - 512) / 720;
      const a = sstep(0.72, 1.02, d) * 0.10;
      if (a > 0.001) put(x, y, [96, 52, 28], a);
    }
  }
}

// ---------------------------------------------------------------------------
// PNG encoder, written from the format spec:
// 8-byte signature, then chunks (length, type, data, CRC-32 over type+data).
// IHDR: 13 bytes, 8-bit, colour type 2 (RGB), no interlace.
// IDAT: zlib stream of scanlines, each prefixed by a filter byte; the best
// of the five filters (None/Sub/Up/Average/Paeth) is picked per row by the
// sum of absolute signed byte values. IEND closes the file.
// ---------------------------------------------------------------------------
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Buffer, start = 0, end = data.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  const crcData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  out.writeUInt32BE(crc32(crcData), 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function encodePNG(): Buffer {
  const bpp = 3;
  const stride = W * bpp;
  // Quantize the float buffer to bytes.
  const raw = Buffer.alloc(H * (stride + 1));
  const prev = Buffer.alloc(stride);
  const cur = Buffer.alloc(stride);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W * 3; x++) {
      const v = buf[y * W * 3 + x];
      cur[x] = clamp(Math.round(v), 0, 255);
    }
    // Try all five filters; keep the one with the smallest signed-byte sum.
    let bestFilter = 0;
    let bestScore = Infinity;
    let bestRow: Buffer | null = null;
    for (let f = 0; f <= 4; f++) {
      const row = Buffer.alloc(stride + 1);
      row[0] = f;
      let score = 0;
      for (let i = 0; i < stride; i++) {
        let pred = 0;
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev[i];
        const upLeft = i >= bpp ? prev[i - bpp] : 0;
        if (f === 1) pred = left;
        else if (f === 2) pred = up;
        else if (f === 3) pred = (left + up) >> 1;
        else if (f === 4) pred = paeth(left, up, upLeft);
        const v = (cur[i] - pred) & 0xff;
        row[i + 1] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = f;
        bestRow = row;
      }
    }
    void bestFilter;
    bestRow!.copy(raw, y * (stride + 1));
    cur.copy(prev);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type 2 = RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------
function main(): void {
  paintBackground();
  paintBokeh();
  paintTable();
  paintSaucerAndSpoon();
  paintSteam();
  paintCup();
  paintEars();
  paintHead();
  paintFace();
  paintFur();
  paintPaws();
  paintVignette();

  const png = encodePNG();
  const outDir = process.env.OUTPUT_DIR ?? "/output";
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "entry.png");
  fs.writeFileSync(outPath, png);
  console.log(`wrote ${outPath} (${png.length} bytes, ${W}x${H})`);
}

main();
