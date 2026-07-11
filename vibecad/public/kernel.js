// VibeCAD kernel — the parametric solid-modeling DSL that model.js runs against.
// Mirrors the API documented in the server's system prompt. Keep the two in sync.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

// CSG is optional — booleans degrade with a clear error if the lib fails to load.
let CSG = null;
try {
  CSG = await import('three-bvh-csg');
} catch (e) {
  console.warn('[vibecad] CSG library unavailable — union/subtract/intersect disabled', e);
}

// Font for text3d — optional, degrades with a clear error.
let FONT = null;
try {
  const [{ FontLoader }] = await Promise.all([import('three/addons/loaders/FontLoader.js')]);
  const data = await (
    await fetch('https://cdn.jsdelivr.net/npm/three@0.169.0/examples/fonts/helvetiker_bold.typeface.json')
  ).json();
  FONT = new FontLoader().parse(data);
} catch (e) {
  console.warn('[vibecad] font unavailable — text3d disabled', e);
}
let TextGeometryClass = null;
try {
  ({ TextGeometry: TextGeometryClass } = await import('three/addons/geometries/TextGeometry.js'));
} catch { /* text3d will throw a clear error */ }

const DEG = Math.PI / 180;

export class Part {
  constructor(geom, matrix) {
    this.geom = geom;
    this.matrix = matrix ? matrix.clone() : new THREE.Matrix4();
  }
  _pre(m) {
    return new Part(this.geom, new THREE.Matrix4().multiplyMatrices(m, this.matrix));
  }
  translate(x = 0, y = 0, z = 0) {
    return this._pre(new THREE.Matrix4().makeTranslation(x, y, z));
  }
  rotateX(deg) { return this._pre(new THREE.Matrix4().makeRotationX(deg * DEG)); }
  rotateY(deg) { return this._pre(new THREE.Matrix4().makeRotationY(deg * DEG)); }
  rotateZ(deg) { return this._pre(new THREE.Matrix4().makeRotationZ(deg * DEG)); }
  scale(sx, sy, sz) {
    if (sy === undefined) { sy = sx; sz = sx; }
    return this._pre(new THREE.Matrix4().makeScale(sx, sy, sz));
  }
  /** Geometry with the accumulated transform baked in (world space). */
  baked() {
    const g = this.geom.clone();
    g.applyMatrix4(this.matrix);
    return g;
  }
}

// --- primitive helpers ------------------------------------------------------

function num(v, what) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} must be a finite number (got ${JSON.stringify(v)})`);
  return v;
}
function pos(v, what) {
  num(v, what);
  if (v <= 0) throw new Error(`${what} must be > 0 (got ${v})`);
  return v;
}

function groundY(geom, h) {
  geom.translate(0, h / 2, 0); // base at y=0
  return geom;
}

function flatShaded(geom) {
  const g = geom.toNonIndexed();
  g.computeVertexNormals();
  return g;
}

export function box(w, d, h) {
  pos(w, 'box width'); pos(d, 'box depth'); pos(h, 'box height');
  return new Part(groundY(new THREE.BoxGeometry(w, h, d), h));
}

export function cylinder(r, h) {
  pos(r, 'cylinder radius'); pos(h, 'cylinder height');
  return new Part(groundY(new THREE.CylinderGeometry(r, r, h, 96), h));
}

export function cone(rBottom, rTop, h) {
  pos(rBottom, 'cone bottom radius'); num(rTop, 'cone top radius'); pos(h, 'cone height');
  if (rTop < 0) throw new Error('cone top radius must be >= 0');
  return new Part(groundY(new THREE.CylinderGeometry(Math.max(rTop, 0.0001), rBottom, h, 96), h));
}

export function sphere(r) {
  pos(r, 'sphere radius');
  return new Part(new THREE.SphereGeometry(r, 64, 40));
}

export function torus(r, tube) {
  pos(r, 'torus radius'); pos(tube, 'torus tube radius');
  const g = new THREE.TorusGeometry(r, tube, 32, 96);
  g.rotateX(-Math.PI / 2); // lie flat, axis = y
  return new Part(g);
}

export function prism(sides, r, h) {
  pos(sides, 'prism sides'); pos(r, 'prism radius'); pos(h, 'prism height');
  const n = Math.max(3, Math.round(sides));
  return new Part(flatShaded(groundY(new THREE.CylinderGeometry(r, r, h, n), h)));
}

export function capsule(r, h) {
  pos(r, 'capsule radius'); pos(h, 'capsule height');
  const mid = Math.max(0.001, h - 2 * r);
  return new Part(groundY(new THREE.CapsuleGeometry(r, mid, 12, 48), h));
}

export function ring(rOuter, rInner, h) {
  pos(rOuter, 'ring outer radius'); pos(rInner, 'ring inner radius'); pos(h, 'ring height');
  if (rInner >= rOuter) throw new Error(`ring inner radius (${rInner}) must be smaller than outer radius (${rOuter})`);
  const shape = new THREE.Shape();
  shape.absarc(0, 0, rOuter, 0, Math.PI * 2, false);
  const hole = new THREE.Path();
  hole.absarc(0, 0, rInner, 0, Math.PI * 2, true);
  shape.holes.push(hole);
  const g = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false, curveSegments: 96 });
  g.rotateX(-Math.PI / 2); // extrusion +z → +y, base at y=0
  return new Part(g);
}

export function roundedBox(w, d, h, radius) {
  pos(w, 'roundedBox width'); pos(d, 'roundedBox depth'); pos(h, 'roundedBox height'); pos(radius, 'roundedBox radius');
  const r = Math.min(radius, w / 2 - 0.01, d / 2 - 0.01, h / 2 - 0.01);
  return new Part(groundY(new RoundedBoxGeometry(w, h, d, 4, r), h));
}

export function lathe(points) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('lathe(points): need at least 2 [radius, height] pairs');
  const v2 = points.map((p, i) => {
    if (!Array.isArray(p) || p.length < 2) throw new Error(`lathe point ${i} must be [radius, height]`);
    num(p[0], `lathe point ${i} radius`); num(p[1], `lathe point ${i} height`);
    if (p[0] < 0) throw new Error(`lathe point ${i} radius must be >= 0`);
    return new THREE.Vector2(p[0], p[1]);
  });
  return new Part(new THREE.LatheGeometry(v2, 96));
}

export function extrude(points, h) {
  if (!Array.isArray(points) || points.length < 3) throw new Error('extrude(points, h): need a closed polygon of at least 3 [x, z] points');
  pos(h, 'extrude height');
  const shape = new THREE.Shape();
  // shape-space y is negated so plan-view [x, z] comes out true after rotateX(-90°)
  shape.moveTo(points[0][0], -points[0][1]);
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i][0], -points[i][1]);
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false });
  g.rotateX(-Math.PI / 2);
  return new Part(flatShaded(g));
}

export function tube(points, r) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('tube(points, r): need at least 2 [x, y, z] points');
  pos(r, 'tube radius');
  const v = points.map((p, i) => {
    if (!Array.isArray(p) || p.length < 3) throw new Error(`tube point ${i} must be [x, y, z]`);
    p.forEach((n, k) => num(n, `tube point ${i}[${k}]`));
    return new THREE.Vector3(p[0], p[1], p[2]);
  });
  const curve = new THREE.CatmullRomCurve3(v);
  return new Part(new THREE.TubeGeometry(curve, Math.max(24, points.length * 10), r, 20, false));
}

export function text3d(str, size = 10, depth = 3) {
  if (!FONT || !TextGeometryClass) throw new Error('text3d unavailable — the font failed to load. Build letterforms from primitives instead.');
  pos(size, 'text3d size'); pos(depth, 'text3d depth');
  const g = new TextGeometryClass(String(str), {
    font: FONT, size, depth, curveSegments: 8, bevelEnabled: false,
  });
  g.computeBoundingBox();
  const bb = g.boundingBox;
  // center horizontally, stand on y=0, center the extrusion
  g.translate(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
  return new Part(g);
}

// --- booleans ----------------------------------------------------------------

function csgOp(opName, parts) {
  if (!CSG) throw new Error(`${opName}() unavailable — the CSG library failed to load. Compose with overlapping primitives instead.`);
  if (parts.length < 2) throw new Error(`${opName}() needs at least two parts`);
  for (const p of parts) if (!(p instanceof Part)) throw new Error(`${opName}() arguments must be parts`);
  const { Brush, Evaluator, ADDITION, SUBTRACTION, INTERSECTION } = CSG;
  const OP = { union: ADDITION, subtract: SUBTRACTION, intersect: INTERSECTION }[opName];
  const ev = new Evaluator();
  ev.useGroups = false;
  let acc = new Brush(parts[0].baked());
  acc.updateMatrixWorld();
  for (let i = 1; i < parts.length; i++) {
    const b = new Brush(parts[i].baked());
    b.updateMatrixWorld();
    acc = ev.evaluate(acc, b, OP);
  }
  acc.geometry.computeVertexNormals();
  return new Part(acc.geometry);
}

export const union = (...parts) => csgOp('union', parts);
export const subtract = (...parts) => csgOp('subtract', parts);
export const intersect = (...parts) => csgOp('intersect', parts);

export const csgAvailable = () => Boolean(CSG);

// --- color -------------------------------------------------------------------

export const DEFAULT_COLOR = '#ece7dc'; // warm bone

export function parseColor(c) {
  if (c == null) return new THREE.Color(DEFAULT_COLOR);
  if (Array.isArray(c) && c.length >= 3) return new THREE.Color(c[0], c[1], c[2]);
  if (typeof c === 'string') {
    // tolerate #rrggbbaa — the alpha channel is handled by parseColorAlpha
    if (/^#[0-9a-f]{8}$/i.test(c)) return new THREE.Color(c.slice(0, 7));
    return new THREE.Color(c);
  }
  throw new Error('color must be an [r, g, b] / [r, g, b, a] array (0..1) or a "#hex" / "#rrggbbaa" string');
}

/** Color + optional alpha: [r,g,b,a] arrays and "#rrggbbaa" strings carry transparency. */
export function parseColorAlpha(c) {
  let alpha = null;
  if (Array.isArray(c) && c.length >= 4 && c[3] != null) {
    num(c[3], 'color alpha');
    alpha = Math.min(1, Math.max(0, c[3]));
  } else if (typeof c === 'string' && /^#[0-9a-f]{8}$/i.test(c)) {
    alpha = parseInt(c.slice(7, 9), 16) / 255;
  }
  return { color: parseColor(c), alpha };
}

// --- procedural textures -------------------------------------------------------
// Each helper paints a 512px canvas; the viewport wraps it as a CanvasTexture.

export class Tex {
  constructor(canvas, pixelated = false) {
    this.canvas = canvas;
    this.pixelated = pixelated;
  }
}

const css = (c) => '#' + parseColor(c).getHexString();

function makeCanvas(size = 512) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return c;
}

export function paint(fn, size = 512) {
  if (typeof fn !== 'function') throw new Error('paint(fn): fn must be (ctx, size) => { ...2D canvas drawing... }');
  const c = makeCanvas(size);
  fn(c.getContext('2d'), c.width);
  return new Tex(c);
}

export function checker(a = '#f4f1ea', b = '#22201c', tiles = 8) {
  return paint((ctx, s) => {
    const t = s / tiles;
    for (let y = 0; y < tiles; y++)
      for (let x = 0; x < tiles; x++) {
        ctx.fillStyle = (x + y) % 2 ? css(b) : css(a);
        ctx.fillRect(x * t, y * t, t + 1, t + 1);
      }
  });
}

export function stripes(colors = ['#d8d3c8', '#b03a2e'], count = 8, angleDeg = 0) {
  if (!Array.isArray(colors) || colors.length < 2) throw new Error('stripes([c1, c2, ...]): need at least 2 colors');
  return paint((ctx, s) => {
    ctx.translate(s / 2, s / 2);
    ctx.rotate((angleDeg * Math.PI) / 180);
    const span = s * 1.5;
    const w = span / count;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = css(colors[i % colors.length]);
      ctx.fillRect(-span / 2 + i * w, -span / 2, w + 1, span);
    }
  });
}

export function dots(bg = '#e8e2d6', dot = '#3a3631', tiles = 8, r = 0.32) {
  return paint((ctx, s) => {
    ctx.fillStyle = css(bg);
    ctx.fillRect(0, 0, s, s);
    ctx.fillStyle = css(dot);
    const t = s / tiles;
    for (let y = 0; y < tiles; y++)
      for (let x = 0; x < tiles; x++) {
        ctx.beginPath();
        ctx.arc(x * t + t / 2, y * t + t / 2, t * r, 0, Math.PI * 2);
        ctx.fill();
      }
  });
}

export function gradient(top = '#fdfbf6', bottom = '#c9c2b2') {
  return paint((ctx, s) => {
    const g = ctx.createLinearGradient(0, 0, 0, s);
    g.addColorStop(0, css(top));
    g.addColorStop(1, css(bottom));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
  });
}

export function noise(a = '#9b948a', b = '#6d675e', scale = 8) {
  return paint((ctx, s) => {
    const ca = parseColor(a), cb = parseColor(b);
    // two octaves of value noise via upscaled random grids
    for (const [cells, alpha] of [[Math.max(2, Math.round(scale)), 1], [Math.max(3, Math.round(scale * 2.7)), 0.45]]) {
      const small = makeCanvas(cells);
      const sctx = small.getContext('2d');
      for (let y = 0; y < cells; y++)
        for (let x = 0; x < cells; x++) {
          const t = Math.random();
          sctx.fillStyle = `rgb(${Math.round((ca.r + (cb.r - ca.r) * t) * 255)},${Math.round((ca.g + (cb.g - ca.g) * t) * 255)},${Math.round((ca.b + (cb.b - ca.b) * t) * 255)})`;
          sctx.fillRect(x, y, 1, 1);
        }
      ctx.globalAlpha = alpha;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(small, 0, 0, s, s);
    }
    ctx.globalAlpha = 1;
  });
}

export function wood(base = '#8a5a33', grain = '#5e3a1e', rings = 14) {
  return paint((ctx, s) => {
    const cb = parseColor(base), cg = parseColor(grain);
    for (let x = 0; x < s; x += 2) {
      const wob = Math.sin(x * 0.045) * 0.5 + Math.sin(x * 0.011) * 0.35 + Math.sin(x * (rings / 80)) * 0.5;
      const t = Math.min(1, Math.max(0, 0.5 + wob * 0.5 + (Math.random() - 0.5) * 0.18));
      ctx.fillStyle = `rgb(${Math.round((cb.r + (cg.r - cb.r) * t) * 255)},${Math.round((cb.g + (cg.g - cb.g) * t) * 255)},${Math.round((cb.b + (cg.b - cb.b) * t) * 255)})`;
      ctx.fillRect(x, 0, 2, s);
    }
    // occasional dark streaks
    ctx.fillStyle = css(grain);
    for (let i = 0; i < rings; i++) {
      ctx.globalAlpha = 0.35;
      const x = Math.random() * s;
      ctx.fillRect(x, 0, 1 + Math.random() * 2, s);
    }
    ctx.globalAlpha = 1;
  });
}

export function marble(base = '#e8e6e1', vein = '#9aa0a8', scale = 4) {
  const size = 256;
  return paint((ctx, s) => {
    const cb = parseColor(base), cv = parseColor(vein);
    const img = ctx.createImageData(s, s);
    const p1 = Math.random() * 100, p2 = Math.random() * 100;
    for (let y = 0; y < s; y++)
      for (let x = 0; x < s; x++) {
        const u = x / s, v = y / s;
        const turb =
          Math.sin(u * 7 + p1) * 0.6 + Math.sin((u + v) * 11 + p2) * 0.3 + Math.sin(v * 5 - p1) * 0.45;
        let t = Math.abs(Math.sin((u * scale + turb) * Math.PI));
        t = Math.pow(t, 6); // sharpen into veins
        const i = (y * s + x) * 4;
        img.data[i] = Math.round((cb.r + (cv.r - cb.r) * t) * 255);
        img.data[i + 1] = Math.round((cb.g + (cv.g - cb.g) * t) * 255);
        img.data[i + 2] = Math.round((cb.b + (cv.b - cb.b) * t) * 255);
        img.data[i + 3] = 255;
      }
    ctx.putImageData(img, 0, 0);
  }, size);
}

// --- Garry's Mod textures ------------------------------------------------------
// Real Source-engine textures served by the local VibeCAD server from the
// user's mounted GMod install (decoded VTF → RGBA). Loading is async: the
// texture starts as a neutral placeholder canvas and repaints in place when
// the pixels arrive ('vibecad:texload' tells the viewport to refresh).

let gmodCatalog = null; // { mounted: boolean, names: Set<string> } — set by app.js at boot
export function setGmodCatalog(cat) { gmodCatalog = cat; }

const gmodTexCache = new Map(); // "name@tiles" -> { canvas, ready, hasAlpha, error }

export function gmodTex(name, tiles = 1) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('gmodTex(name): name must be a texture path like "brick/brickwall003a"');
  }
  const clean = name.trim().replace(/\\/g, '/').replace(/^materials\//i, '').replace(/\.vtf$/i, '').toLowerCase();
  if (gmodCatalog && !gmodCatalog.mounted) {
    throw new Error('gmodTex unavailable — no Garry\'s Mod install is mounted. Use the procedural textures instead.');
  }
  const t = Math.max(1, Math.min(16, Math.round(Number(tiles) || 1)));
  const key = `${clean}@${t}`;

  let entry = gmodTexCache.get(key);
  if (!entry) {
    const canvas = makeCanvas(512);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#a8a49b';
    ctx.fillRect(0, 0, 512, 512);
    entry = { canvas, ready: false, hasAlpha: false, error: null };
    gmodTexCache.set(key, entry);
    loadGmodTex(clean, t, entry);
  } else if (entry.error) {
    throw new Error(entry.error);
  }

  const tex = new Tex(entry.canvas);
  tex.gmodEntry = entry;
  tex.gmodName = clean; // AD2 export applies this as the prop's material override
  return tex;
}

async function loadGmodTex(name, tiles, entry) {
  try {
    const res = await fetch(`/api/gmod/tex?name=${encodeURIComponent(name)}`);
    if (!res.ok) {
      const detail = await res.json().catch(() => null);
      throw new Error(detail?.error?.message || `texture "${name}" not found in the mounted GMod install — pick one from the listed materials`);
    }
    const w = Number(res.headers.get('x-tex-width'));
    const h = Number(res.headers.get('x-tex-height'));
    entry.hasAlpha = res.headers.get('x-tex-alpha') === '1';
    const rgba = new Uint8ClampedArray(await res.arrayBuffer());

    const src = document.createElement('canvas');
    src.width = w; src.height = h;
    src.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);

    const ctx = entry.canvas.getContext('2d');
    const s = entry.canvas.width;
    ctx.clearRect(0, 0, s, s);
    const cell = s / tiles;
    for (let y = 0; y < tiles; y++) {
      for (let x = 0; x < tiles; x++) ctx.drawImage(src, x * cell, y * cell, cell, cell);
    }
    entry.ready = true;
  } catch (e) {
    entry.error = e.message;
    console.warn('[vibecad] gmodTex:', e.message);
  }
  window.dispatchEvent(new CustomEvent('vibecad:texload'));
}

export function bricks(brick = '#9b4a3b', mortar = '#d9d2c7', rows = 6) {
  return paint((ctx, s) => {
    ctx.fillStyle = css(mortar);
    ctx.fillRect(0, 0, s, s);
    const bh = s / rows;
    const bw = bh * 2.1;
    const gap = Math.max(2, s * 0.012);
    const cbrick = parseColor(brick);
    for (let r = 0; r < rows; r++) {
      const off = r % 2 ? -bw / 2 : 0;
      for (let x = off; x < s; x += bw) {
        const jitter = 0.85 + Math.random() * 0.3;
        ctx.fillStyle = `rgb(${Math.round(cbrick.r * 255 * jitter)},${Math.round(cbrick.g * 255 * jitter)},${Math.round(cbrick.b * 255 * jitter)})`;
        ctx.fillRect(x + gap / 2, r * bh + gap / 2, bw - gap, bh - gap);
      }
    }
  });
}

// --- params ------------------------------------------------------------------

function niceStep(min, max) {
  const raw = Math.max((max - min) / 100, 1e-6);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / pow;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * pow;
}

// --- the build ----------------------------------------------------------------

/**
 * Execute model.js source in the kernel sandbox.
 * @returns {{ parts: {name, color, part}[], params: object[], title: string|null, error: Error|null }}
 */
export function buildModel(code, paramOverrides = {}) {
  const parts = [];
  const params = [];
  const paramIndex = new Map();
  let modelTitle = null;

  const api = {
    title(t) { modelTitle = String(t); },

    param(name, value, min, max, step) {
      if (typeof name !== 'string' || !name) throw new Error('param(name, value, ...): name must be a non-empty string');
      num(value, `param "${name}" value`);
      if (paramIndex.has(name)) return paramIndex.get(name).current;
      let lo = min, hi = max;
      if (lo === undefined) lo = Math.round(Math.min(value * 0.25, value - 1) * 100) / 100;
      if (hi === undefined) hi = Math.round(value * 2.5 * 100) / 100;
      if (hi <= lo) hi = lo + Math.max(1, Math.abs(lo));
      const st = step ?? niceStep(lo, hi);
      const current = (name in paramOverrides) ? paramOverrides[name] : value;
      const rec = { name, def: value, min: lo, max: hi, step: st, current };
      params.push(rec);
      paramIndex.set(name, rec);
      return current;
    },

    add(part, opts = {}) {
      if (!(part instanceof Part)) throw new Error('add(part, {name, color}): first argument is not a part — did you forget a primitive call?');
      const name = opts.name || `part${parts.length + 1}`;
      if (parts.some((p) => p.name === name)) throw new Error(`duplicate part name "${name}" — every add() needs a unique name`);
      if (opts.texture != null && !(opts.texture instanceof Tex)) {
        throw new Error('texture must come from checker/stripes/dots/gradient/noise/wood/marble/bricks/paint');
      }
      const clamp01 = (v, what) => {
        if (v == null) return undefined;
        num(v, what);
        return Math.min(1, Math.max(0, v));
      };
      // textured parts default to white so the map isn't tinted
      const parsed = opts.color == null && opts.texture
        ? { color: new THREE.Color('#ffffff'), alpha: null }
        : parseColorAlpha(opts.color);
      // explicit opacity wins; otherwise the color's alpha channel is the opacity
      const opacity = clamp01(opts.opacity, `"${name}" opacity`) ?? (parsed.alpha != null ? parsed.alpha : undefined);
      const style = {
        tex: opts.texture || null,
        roughness: clamp01(opts.roughness, `"${name}" roughness`),
        metalness: clamp01(opts.metalness, `"${name}" metalness`),
        opacity,
        emissive: opts.emissive != null ? parseColor(opts.emissive) : null,
        glow: opts.glow != null ? Math.max(0, opts.glow) : undefined,
        bump: opts.bump != null ? Math.max(0, opts.bump) : undefined,
        flat: Boolean(opts.flat),
      };
      parts.push({ name, color: parsed.color, part, style });
    },

    box, cylinder, cone, sphere, torus, prism, capsule, ring, roundedBox, lathe, extrude, tube, text3d,
    union, subtract, intersect,
    checker, stripes, dots, gradient, noise, wood, marble, bricks, paint, gmodTex,
  };

  let error = null;
  try {
    const names = Object.keys(api);
    const fn = new Function(...names, `"use strict";\n${code}`);
    fn(...names.map((n) => api[n]));
  } catch (e) {
    error = e instanceof Error ? e : new Error(String(e));
  }

  return { parts, params, title: modelTitle, error };
}
