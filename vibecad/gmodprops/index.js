// VibeCAD → AdvDupe2 export.
// Converts the model's triangle soup into Garry's Mod PHX props using the
// verified pipeline from the advance-dupe-2-editor project (voxelize →
// greedy mesh → exact guillotine packing → AD2 rev-5 encode). Each VibeCAD
// part is packed separately so its color, transparency, and GMod material
// override survive onto the props.

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Canonical pipeline modules — the same code the OBJ converter uses.
// (The standalone vibecad repo carries .cjs copies instead.)
const Voxelizer = require('../../obj-to-props/voxelizer.js');
const GreedyMesher = require('../../obj-to-props/greedy-mesh.js');
const PropMatcher = require('../../obj-to-props/prop-matcher.js');
const { encodeAD2, Vector, Angle } = require('../../obj-to-props/ad2encoder-local.js');

const GRID = 12; // nominal pipeline grid (the packer scales to the true PHX unit)

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * @param {object} req
 * @param {string} req.name
 * @param {Array<{name, color:[r,g,b] (0-255), alpha:number, material:string|null,
 *                triangles: number[][][] }>} req.parts - three.js world space (Y up, mm-ish)
 * @param {object} req.options - { scale, voxelSize, fillInterior, weld, maxProps, zOffset }
 * @returns {{ buffer: Buffer, props: number, truncated: boolean, scale: number, voxelSize: number }}
 */
export function buildAD2({ name, parts, options = {} }) {
  // scale = Source units per model unit; keeps the model's real proportions
  // (NOT normalized to a fixed height, which under-resolved detailed models
  // into blobs). detail is the base voxel size; the retry loop below coarsens
  // it if the prop count blows past the limit, so the export never fails.
  const scale = clamp(Number(options.scale) || 8, 0.05, 2000);
  const baseVoxel = Math.max(GRID, Math.round((Number(options.voxelSize) || GRID) / GRID) * GRID);
  const fillInterior = options.fillInterior !== false;
  const weld = options.weld !== false;
  const maxProps = clamp(Number(options.maxProps) || 4000, 50, 20000);
  const zOffset = Number.isFinite(Number(options.zOffset)) ? Number(options.zOffset) : -160;

  // ground the model at z = 0
  let minY = Infinity;
  for (const p of parts) {
    for (const tri of p.triangles) {
      for (const v of tri) if (v[1] < minY) minY = v[1];
    }
  }
  if (!Number.isFinite(minY)) throw new Error('Model has no geometry to export.');

  // three (x, y, z; Y up) -> Source (x, -z, y; Z up), grounded, real proportions
  const toSource = (v) => [v[0] * scale, -v[2] * scale, (v[1] - minY) * scale];

  // pre-transform each part once (bounds recomputed per attempt from these)
  const srcParts = [];
  for (const part of parts) {
    if (!Array.isArray(part.triangles) || part.triangles.length === 0) continue;
    const tris = part.triangles.map((t) => t.map(toSource));
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const tri of tris) {
      for (const v of tri) {
        for (let i = 0; i < 3; i++) {
          if (v[i] < min[i]) min[i] = v[i];
          if (v[i] > max[i]) max[i] = v[i];
        }
      }
    }
    srcParts.push({
      tris, min, max,
      color: Array.isArray(part.color) && part.color.length >= 3
        ? part.color.slice(0, 3).map((c) => clamp(Math.round(c), 0, 255))
        : [200, 200, 200],
      alpha: clamp(Math.round((Number.isFinite(part.alpha) ? part.alpha : 1) * 255), 0, 255),
      material: typeof part.material === 'string' && part.material.trim() ? part.material.trim() : null,
    });
  }
  if (srcParts.length === 0) throw new Error('Nothing to export — no visible geometry.');

  // Retry loop (from the original obj-to-props converter): pack the whole
  // model, and if it exceeds the prop budget, coarsen the voxel size and try
  // again rather than dropping parts. This is why it "never failed".
  let entities = [];
  let truncated = false;
  let voxelSize = baseVoxel;
  for (let attempt = 0; attempt < 8; attempt++) {
    const matcher = new PropMatcher();
    entities = [];
    truncated = false;

    for (const sp of srcParts) {
      if (entities.length >= maxProps) { truncated = true; break; }
      // every part shares ONE global voxel grid: snap the origin to a
      // voxel-size multiple so separately packed parts stay flush in game
      const min = sp.min.map((c) => Math.floor(c / voxelSize) * voxelSize);
      const voxelData = Voxelizer.voxelize(sp.tris, sp.tris.map(() => sp.color), { min, max: sp.max }, voxelSize, fillInterior);
      const { blocks } = GreedyMesher.mesh(voxelData);
      const { entities: packed, stats } = matcher.matchAll(blocks, { maxProps: maxProps - entities.length });
      if (stats.truncated) truncated = true;
      for (const e of packed) {
        e.alpha = sp.alpha;
        e.material = sp.material;
        entities.push(e);
      }
    }

    if (!truncated) break;
    voxelSize += GRID; // too many props — coarsen and retry
  }

  if (entities.length === 0) throw new Error('Nothing packed — try a larger scale.');

  // bottom of the dupe (visual boxes), for the paste ground offset
  let minZ = Infinity;
  for (const e of entities) {
    const bottom = (e.vz !== undefined ? e.vz : e.z) - (e.worldSz || 0) / 2;
    if (bottom < minZ) minZ = bottom;
  }

  const ad2Entities = {};
  const ad2Constraints = {};
  let constraintIndex = 1;

  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    const pos = Vector(e.x, e.y, e.z);
    const ang = Angle(e.pitch || 0, e.yaw || 0, e.roll || 0);
    const c = e.color || [200, 200, 200];

    const mods = {
      colour: {
        Color: { r: c[0], g: c[1], b: c[2], a: e.alpha },
        // RENDERMODE_TRANSALPHA so alpha actually renders in game
        RenderMode: e.alpha < 255 ? 4 : 0,
        RenderFX: 0,
      },
    };
    if (e.material) mods.material = { MaterialOverride: e.material };

    ad2Entities[String(i + 1)] = {
      Class: 'prop_physics',
      Model: e.model,
      Skin: 0,
      CollisionGroup: 0,
      Pos: pos,
      Angle: ang,
      Frozen: true,
      EntityMods: mods,
      PhysicsObjects: { 0: { Pos: pos, Angle: ang, Frozen: true } },
    };

    if (weld && i > 0) {
      ad2Constraints[String(constraintIndex++)] = {
        Type: 'Weld', Ent1: i, Ent2: i + 1, Bone1: 0, Bone2: 0, forcelimit: 0,
      };
    }
  }

  const head = entities[0];
  const dupeData = {
    Entities: ad2Entities,
    Constraints: ad2Constraints,
    HeadEnt: {
      Index: 1,
      Pos: Vector(head.x, head.y, head.z),
      Z: head.z - (Number.isFinite(minZ) ? minZ : head.z) + zOffset,
    },
  };

  const buffer = encodeAD2(dupeData, {
    name: name || 'VibeCAD build',
    description: `VibeCAD export - ${entities.length} props`,
  });

  return { buffer, props: entities.length, truncated, scale, voxelSize };
}
