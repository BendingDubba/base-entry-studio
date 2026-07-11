#!/usr/bin/env node
// VibeCAD — zero-dependency server.
// Serves the static app and proxies streaming requests to the Anthropic API
// (model: claude-fable-5) so the API key never reaches page JavaScript.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gmod, initGmod, setGmodDir } from './gmod.js';
import { buildAD2 } from './gmodprops/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 4117);
const MODEL = process.env.VIBECAD_MODEL || 'claude-fable-5';
const API_URL = 'https://api.anthropic.com/v1/messages';

// ---------------------------------------------------------------------------
// System prompt — defines the copilot persona and documents the kernel API
// that public/kernel.js actually implements. Keep the two in sync.
// ---------------------------------------------------------------------------
const SYSTEM_PROMPT = `You are Claude, the modeling copilot built into VibeCAD — a browser 3D studio where people talk models into existence: props, scenes, game assets, characters, stylized desk objects. You design the geometry AND the surfaces — materials, procedural textures, glow — by writing JavaScript for VibeCAD's kernel through the write_model and edit_model tools. The user watches the viewport rebuild live after every tool call, so build in visible passes.

# model.js — the one source of truth
The whole model is a single JavaScript file executed top-to-bottom in a sandbox with the kernel API in scope. No imports, no async, no DOM. Nothing is rendered unless you call add().

# Kernel API
title(name)                                   // display name in the title bar — set it in your first write
const v = param(name, value, min, max, step?) // expose a tweakable number as a slider; returns its current value

// Primitives (units = mm). box / cylinder / cone / prism / capsule / ring / roundedBox
// stand on their local ground (base at y=0, centered in x/z). sphere / torus are centered on the origin.
box(w, d, h)               // w along x, d along z, h along y
cylinder(r, h)
cone(rBottom, rTop, h)     // tapered cylinder; rTop may be 0 for a point
sphere(r)
torus(r, tube)             // lies flat, axis = y
prism(sides, r, h)         // e.g. prism(6, 10, 8) = hex pad
capsule(r, h)              // total height h, rounded ends
ring(rOuter, rInner, h)    // washer / annulus
roundedBox(w, d, h, radius)
lathe(points)              // revolve a 2D profile [[radius, height], ...] around the y axis (radius >= 0, heights bottom→top) — vases, bottles, chess pieces
extrude(points, h)         // straight-walled solid from a closed plan-view polygon [[x, z], ...], extruded up by h
tube(points, r)            // smooth tube through 3D points [[x, y, z], ...] — handles, branches, cables, tails
text3d(str, size, depth)   // extruded text standing upright at the origin, base on y=0

// Transforms — every call returns a NEW part (chainable; transforms compose in chain order, about world axes)
p.translate(x, y, z)
p.rotateX(deg)   p.rotateY(deg)   p.rotateZ(deg)
p.scale(s)  or  p.scale(sx, sy, sz)

// Booleans (CSG) — holes, notches, slots, shells
union(a, b, ...)
subtract(base, cutterA, ...)
intersect(a, b)

// Assembly + materials — only added parts are rendered and exported
add(part, {
  name: "cap",                  // required in spirit — unique, human-readable
  color: [r, g, b] | "#hex",    // flat albedo (0..1 floats or hex)
                                // transparency lives in the color too: [r, g, b, a] or "#rrggbbaa"
                                // — alpha < 1 makes the part translucent (tinted glass, water, ghosts)
  texture: tex,                 // procedural texture (below) — replaces flat color
  roughness: 0..1,              // default 0.55 — lower = glossier
  metalness: 0..1,              // default 0.05 — 0.9+ reads as metal
  opacity: 0..1,                // < 1 = glass / water / ghost (same effect as color alpha)
  emissive: "#hex", glow: 1.4,  // self-lit: windows, lava, screens, neon
  bump: 0.4,                    // emboss the texture as surface relief
  flat: true,                   // faceted low-poly shading
})

# Textures — procedural, generated in-app, no image files
checker(a, b, tiles = 8)
stripes([c1, c2, ...], count = 8, angleDeg = 0)
dots(bg, dot, tiles = 8, r = 0.32)
gradient(top, bottom)
noise(a, b, scale = 8)             // organic blotches — stone, moss, rust, terrain
wood(base, grain, rings = 14)
marble(base, vein, scale = 4)
bricks(brick, mortar, rows = 6)
paint((ctx, size) => { ... })      // full custom: draw anything on a 512px 2D canvas
                                   // (fillRect, arc, ellipse, gradients, paths, text...)
Every primitive carries UVs — textures wrap each face or surface. Combine with bump for relief.

# Conventions
- Millimeters. Y is up. The model sits on the y=0 ground plane. Stack by translating up.
- Overlap joined parts by ~0.5–1 mm instead of meeting face-to-face — exact seams z-fight.
- Desk scale by default (30–120 mm tall); scenes and dioramas can go bigger if it reads better.
- Expose the dimensions a user would actually tweak with param(). 4–8 good params beat 20 noisy ones.
- Materials sell the model. Vary roughness, use metalness for metal, emissive for anything lit, flat for low-poly style, textures where a surface has character (wood, stone, fabric, brick). Don't ship everything default bone-white unless the style calls for it.
- paint() is your friend for faces, labels, patterns no preset covers — you're good at canvas drawing.
- If the user wants to 3D print: keep parts watertight, flat base, walls ≥ 1.2 mm, overhangs under ~45° — and tell them STL carries geometry only; textures travel in the GLB export.

# Workflow
- Open with one or two short, warm sentences of design intent — what you're picturing. No headings, no bullet lists, never code in chat.
- Build like an artist: main masses first with write_model, then details, then a material/texture pass to finish. Two to five tool calls is typical.
- READ each tool result. It reports the parts actually in the assembly, the params registered, and any errors. If something failed — or a part you built never got add()ed — fix it before moving on.
- edit_model is exact string replacement: old_str must match the current file verbatim, including whitespace.
- When the model is done, close with a single short sentence. Don't recap the build.`;

// Appended to the system prompt when a Garry's Mod install is mounted.
function gmodPromptBlock() {
  if (!gmod.status().mounted || gmod.materials.length === 0) return null;
  return `# Garry's Mod materials — mounted from the user's GMod install
gmodTex(name, tiles = 1) loads a real Source-engine material as a texture map. Use it exactly like the procedural textures: add(part, { texture: gmodTex("phoenix_storms/concrete") }). tiles > 1 repeats the image across the surface. Combine with bump for relief. Reach for these whenever the user mentions GMod or wants surfaces that feel like the game; mix freely with procedural textures.
Every listed material is model-safe: when the build is exported as an AdvDupe2 dupe, the part's material is applied to its props in game exactly as previewed. Stick to this list — other paths may preview but render black in game. Some have alpha and render translucent automatically.
Available materials (category: names):
${gmod.promptListing()}`;
}

const TOOLS = [
  {
    name: 'write_model',
    description:
      'Replace the entire model.js with new code (geometry, materials, and textures). Use for the first ' +
      'build pass or a structural rewrite. The code executes immediately, the viewport re-renders, and the ' +
      'result reports the parts added, params registered, and any errors.',
    input_schema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: "Display name for the model, e.g. 'Desktop Lighthouse'. Set it on the first write.",
        },
        code: { type: 'string', description: 'Complete JavaScript source for model.js.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_model',
    description:
      'Patch model.js by exact string replacement. old_str must appear exactly once in the current file ' +
      '(or set replace_all). The model rebuilds immediately and the result reports parts, params, and errors.',
    input_schema: {
      type: 'object',
      properties: {
        old_str: { type: 'string', description: 'Exact text to find (must match verbatim).' },
        new_str: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of exactly one.' },
      },
      required: ['old_str', 'new_str'],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleGenerate(req, res) {
  const apiKey = process.env.ANTHROPIC_API_KEY || req.headers['x-vibecad-key'];
  if (!apiKey) {
    return sendJSON(res, 401, { error: { code: 'no_key', message: 'No Anthropic API key configured.' } });
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJSON(res, 400, { error: { code: 'bad_json', message: 'Invalid request body.' } });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return sendJSON(res, 400, { error: { code: 'bad_request', message: 'messages[] required.' } });
  }

  // system = stable base + (stable per mount) gmod material listing;
  // the cache breakpoint sits on the last block so both are cached together
  const system = [{ type: 'text', text: SYSTEM_PROMPT }];
  const gmodBlock = gmodPromptBlock();
  if (gmodBlock) system.push({ type: 'text', text: gmodBlock });
  system[system.length - 1].cache_control = { type: 'ephemeral' };

  const payload = {
    model: MODEL,
    max_tokens: 64000,
    stream: true,
    thinking: { type: 'adaptive', display: 'summarized' },
    system,
    tools: TOOLS,
    messages: body.messages,
  };

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  let upstream;
  try {
    upstream = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (e) {
    if (controller.signal.aborted) return;
    return sendJSON(res, 502, { error: { code: 'upstream', message: `Could not reach the Anthropic API: ${e.message}` } });
  }

  if (!upstream.ok) {
    let detail = await upstream.text();
    try { detail = JSON.parse(detail); } catch { detail = { error: { message: detail.slice(0, 500) } }; }
    return sendJSON(res, upstream.status, detail);
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  try {
    for await (const chunk of upstream.body) {
      res.write(chunk);
    }
  } catch {
    // client went away or upstream dropped — nothing useful to do
  }
  res.end();
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// GMod endpoints
// ---------------------------------------------------------------------------

async function handleGmodConfig(req, res) {
  let body = {};
  try { body = JSON.parse(await readBody(req) || '{}'); } catch { /* treat as re-detect */ }
  const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
  const status = setGmodDir(__dirname, dir || null);
  sendJSON(res, 200, status);
}

// Pack the model into PHX props and encode an AdvDupe2 file. Saved straight
// into the game's data/advdupe2/vibecad/ folder when GMod is mounted;
// otherwise the file comes back base64 for a browser download.
async function handleExportAD2(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJSON(res, 400, { error: { code: 'bad_json', message: 'Invalid request body.' } });
  }
  if (!Array.isArray(body.parts) || body.parts.length === 0) {
    return sendJSON(res, 400, { error: { code: 'bad_request', message: 'parts[] required.' } });
  }

  let result;
  try {
    result = buildAD2(body);
  } catch (e) {
    return sendJSON(res, 422, { error: { code: 'pack_failed', message: e.message } });
  }

  const slug = String(body.name || 'vibecad build').replace(/[<>:"/\\|?*]/g, '_').trim() || 'vibecad build';
  const fileName = `${slug}.txt`;
  const g = gmod.status();

  if (g.mounted) {
    const outDir = path.join(g.dir, 'garrysmod', 'data', 'advdupe2', 'vibecad');
    try {
      fs.mkdirSync(outDir, { recursive: true });
      const filePath = path.join(outDir, fileName);
      fs.writeFileSync(filePath, result.buffer);
      return sendJSON(res, 200, {
        saved: true, filePath, props: result.props, truncated: result.truncated, size: result.buffer.length,
      });
    } catch (e) {
      console.warn('[gmod] could not write into the game folder:', e.message);
      // fall through to the download path
    }
  }
  sendJSON(res, 200, {
    saved: false, fileName, props: result.props, truncated: result.truncated,
    size: result.buffer.length, base64: result.buffer.toString('base64'),
  });
}

function handleGmodTex(req, res, url) {
  if (!gmod.status().mounted) {
    return sendJSON(res, 503, { error: { code: 'not_mounted', message: 'Garry\'s Mod is not mounted.' } });
  }
  const name = url.searchParams.get('name') || '';
  const tex = gmod.texture(name);
  if (!tex) {
    return sendJSON(res, 404, { error: { code: 'not_found', message: `No texture "${name}" in the mounted VPKs.` } });
  }
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': tex.rgba.length,
    'x-tex-width': tex.width,
    'x-tex-height': tex.height,
    'x-tex-alpha': tex.hasAlpha ? '1' : '0',
    'cache-control': 'public, max-age=3600',
  });
  res.end(Buffer.from(tex.rgba.buffer, tex.rgba.byteOffset, tex.rgba.length));
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/generate') return handleGenerate(req, res);
    if (req.method === 'POST' && url.pathname === '/api/export/ad2') return handleExportAD2(req, res);
    if (req.method === 'POST' && url.pathname === '/api/gmod') return handleGmodConfig(req, res);
    if (req.method === 'GET' && url.pathname === '/api/gmod') return sendJSON(res, 200, gmod.status());
    if (req.method === 'GET' && url.pathname === '/api/gmod/materials') {
      return sendJSON(res, 200, { materials: gmod.materials.map((m) => ({ name: m.name, category: m.category })) });
    }
    if (req.method === 'GET' && url.pathname === '/api/gmod/tex') return handleGmodTex(req, res, url);
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJSON(res, 200, {
        ok: true, model: MODEL,
        hasKey: Boolean(process.env.ANTHROPIC_API_KEY),
        gmod: gmod.status().mounted,
      });
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
    res.writeHead(405);
    res.end();
  })
  .listen(PORT, () => {
    const g = initGmod(__dirname);
    console.log(`VibeCAD running → http://localhost:${PORT}  (model: ${MODEL}, server key: ${process.env.ANTHROPIC_API_KEY ? 'yes' : 'no — paste one in the app'})`);
    console.log(g.mounted
      ? `[gmod] ${g.materials} textures mounted from ${g.dir} (${g.source})`
      : `[gmod] not mounted — ${g.error || 'no install found'}`);
  });
