#!/usr/bin/env node
// Base-entry generator server (zero-dep, CommonJS).
// Serves the renderer, provides GMod textures for the preview, and encodes
// placed plate props directly into an AdvDupe2 dupe (no voxelization).

const http = require('http');
const fs = require('fs');
const path = require('path');

const { gmod, initGmod, setGmodDir } = require('../obj-to-props/gmod-materials.js');
const { encodeAD2, Vector, Angle } = require('../obj-to-props/ad2encoder-local.js');
const { decodeAD2 } = require('../ad2decoder.js');

const PORT = Number(process.env.PORT || 4200);
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const MODEL = process.env.BASEENTRY_MODEL || 'claude-fable-5';
const API_URL = 'https://api.anthropic.com/v1/messages';

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json',
};

function sendJSON(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}

function readBody(req, limit = 40 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0; const chunks = [];
        req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); return; } chunks.push(c); });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

// ── direct props -> AdvDupe2 ─────────────────────────────────────────
function buildDupe(name, props, opts = {}) {
    if (!Array.isArray(props) || props.length === 0) throw new Error('no props to export');
    const weld = opts.weld !== false;
    const zOffset = Number.isFinite(Number(opts.zOffset)) ? Number(opts.zOffset) : -160;

    // lowest visual bottom for the ground offset
    let minZ = Infinity;
    for (const p of props) {
        const cz = (p.vcenter ? p.vcenter[2] : p.pos[2]);
        const bottom = cz - (p.wdims ? p.wdims[2] / 2 : 0);
        if (bottom < minZ) minZ = bottom;
    }

    const Entities = {};
    const Constraints = {};
    let ci = 1;
    for (let i = 0; i < props.length; i++) {
        const p = props[i];
        const color = Array.isArray(p.color) && p.color.length >= 3 ? p.color : [200, 200, 200];
        const alpha = Number.isFinite(p.alpha) ? p.alpha : 255;
        const pos = Vector(p.pos[0], p.pos[1], p.pos[2]);
        const ang = Angle(p.angle[0], p.angle[1], p.angle[2]);
        const skin = Number.isFinite(p.skin) ? p.skin : 0;
        const mods = {
            colour: {
                Color: { r: color[0], g: color[1], b: color[2], a: alpha },
                RenderMode: alpha < 255 ? 4 : 0, RenderFX: 0,
            },
        };
        if (p.material && gmod.has(p.material)) mods.material = { MaterialOverride: p.material };

        const cls = p.class || 'prop_physics';
        const ent = {
            Class: cls, Model: p.model, Skin: skin, CollisionGroup: 0,
            Pos: pos, Angle: ang, Frozen: true,
            ColorR: color[0], ColorG: color[1], ColorB: color[2], ColorA: alpha,
            EntityMods: mods,
            PhysicsObjects: { 0: { Pos: pos, Angle: ang, Frozen: true } },
        };
        // E2 chips: best-effort source embed (AD2/Wire's exact dupe key for this is
        // undocumented outside the live addon — this is unverified, the app also
        // hands the user the raw code to paste by hand as a reliable fallback).
        if (cls === 'gmod_wire_expression2' && typeof p.code === 'string' && p.code) {
            ent.WireTable = { entextra: { editor: p.code, name: 'expression2' } };
        }
        Entities[String(i + 1)] = ent;
        if (weld && i > 0) {
            Constraints[String(ci++)] = { Type: 'Weld', Ent1: i, Ent2: i + 1, Bone1: 0, Bone2: 0, forcelimit: 0 };
        }
    }

    const head = props[0];
    const dupe = {
        Entities, Constraints,
        HeadEnt: {
            Index: 1,
            Pos: Vector(head.pos[0], head.pos[1], head.pos[2]),
            Z: head.pos[2] - (Number.isFinite(minZ) ? minZ : head.pos[2]) + zOffset,
        },
    };
    return encodeAD2(dupe, { name: name || 'base entry', description: `Base entry - ${props.length} props` });
}

async function handleExport(req, res) {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendJSON(res, 400, { error: 'bad json' }); }
    let buffer;
    try { buffer = buildDupe(body.name, body.props, body.options || {}); }
    catch (e) { return sendJSON(res, 422, { error: e.message }); }

    const slug = String(body.name || 'base entry').replace(/[<>:"/\\|?*]/g, '_').trim() || 'base entry';
    const fileName = `${slug}.txt`;
    const g = gmod.status();
    if (g.mounted) {
        const outDir = path.join(g.dir, 'garrysmod', 'data', 'advdupe2', 'baseentry');
        try {
            fs.mkdirSync(outDir, { recursive: true });
            const filePath = path.join(outDir, fileName);
            fs.writeFileSync(filePath, buffer);
            return sendJSON(res, 200, { saved: true, filePath, props: body.props.length, size: buffer.length });
        } catch (e) { /* fall through to download */ }
    }
    sendJSON(res, 200, { saved: false, fileName, props: body.props.length, size: buffer.length, base64: buffer.toString('base64') });
}

// ── models: search + hull info + dupe import ────────────────────────
function handleModels(res, url) {
    if (!gmod.status().mounted) return sendJSON(res, 200, { models: [] });
    const q = url.searchParams.get('q') || '';
    const limit = Math.min(500, Number(url.searchParams.get('limit')) || 300);
    sendJSON(res, 200, { models: gmod.listModels(q, limit) });
}
function handleModelInfo(res, url) {
    const info = gmod.modelHull(url.searchParams.get('model') || '');
    if (!info) return sendJSON(res, 404, { error: 'model not found' });
    sendJSON(res, 200, info);
}
async function handleImport(req, res) {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendJSON(res, 400, { error: 'bad json' }); }
    let buf;
    try { buf = Buffer.from(String(body.base64 || '').replace(/^data:[^,]*,/, ''), 'base64'); } catch { return sendJSON(res, 400, { error: 'bad file' }); }
    let dec;
    try { dec = decodeAD2(buf); } catch (e) { return sendJSON(res, 422, { error: 'could not read dupe: ' + e.message }); }

    // model strings come from an untrusted uploaded file — only pass through plausible
    // GMod model paths so nothing exotic (HTML/script-ish content) reaches the client
    const MODEL_RE = /^models\/[a-z0-9_/.\-]{1,180}\.mdl$/i;
    const isSafeModel = (m) => MODEL_RE.test(m) && !m.includes('..');

    const ents = Array.isArray(dec.dupe.Entities) ? dec.dupe.Entities : Object.values(dec.dupe.Entities || {});
    const hullCache = new Map();
    const out = [];
    for (const e of ents) {
        if (!e || !e.Model || !isSafeModel(e.Model)) continue;
        const phys = e.PhysicsObjects && (e.PhysicsObjects[0] || e.PhysicsObjects['0']);
        const P = e.Pos || (phys && phys.Pos);
        const A = e.Angle || (phys && phys.Angle);
        if (!P || !A) continue;
        const c = (e.EntityMods && e.EntityMods.colour && e.EntityMods.colour.Color) || {};
        if (!hullCache.has(e.Model)) hullCache.set(e.Model, gmod.modelHull(e.Model));
        out.push({
            model: e.Model,
            pos: [P.x, P.y, P.z], angle: [A.p, A.y, A.r],
            color: [c.r ?? e.ColorR ?? 200, c.g ?? e.ColorG ?? 200, c.b ?? e.ColorB ?? 200],
            alpha: c.a ?? e.ColorA ?? 255,
            hull: hullCache.get(e.Model),
        });
    }
    sendJSON(res, 200, { entities: out, count: out.length });
}

function handleTex(res, url) {
    if (!gmod.status().mounted) return sendJSON(res, 503, { error: 'gmod not mounted' });
    const t = gmod.texture(url.searchParams.get('name') || '');
    if (!t) return sendJSON(res, 404, { error: 'texture not found' });
    res.writeHead(200, {
        'content-type': 'application/octet-stream', 'content-length': t.rgba.length,
        'x-tex-width': t.width, 'x-tex-height': t.height, 'x-tex-alpha': t.hasAlpha ? '1' : '0',
        'cache-control': 'public, max-age=3600',
    });
    res.end(Buffer.from(t.rgba.buffer, t.rgba.byteOffset, t.rgba.length));
}

// ── previews: spawn icons + material thumbnails ─────────────────────
const zlib = require('zlib');
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
})();
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
}
function encodePNG(width, height, rgba) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
    const raw = Buffer.alloc(height * (1 + width * 4));
    for (let y = 0; y < height; y++) {
        raw[y * (1 + width * 4)] = 0; // filter: none
        rgba.copy(raw, y * (1 + width * 4) + 1, y * width * 4, (y + 1) * width * 4);
    }
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}
function downsampleRGBA(rgba, sw, sh, tw, th) {
    const out = Buffer.alloc(tw * th * 4);
    for (let y = 0; y < th; y++) {
        const y0 = Math.floor(y * sh / th), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sh / th));
        for (let x = 0; x < tw; x++) {
            const x0 = Math.floor(x * sw / tw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sw / tw));
            let r = 0, g = 0, b = 0, a = 0, n = 0;
            for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
                const i = (yy * sw + xx) * 4;
                r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; a += rgba[i + 3]; n++;
            }
            const o = (y * tw + x) * 4;
            out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
        }
    }
    return out;
}
const thumbCache = new Map(); // "name@size" -> PNG buffer
function handleThumb(res, url) {
    if (!gmod.status().mounted) { res.writeHead(503); return res.end(); }
    const name = url.searchParams.get('name') || '';
    const size = Math.max(16, Math.min(128, Number(url.searchParams.get('size')) || 64));
    const key = name.toLowerCase() + '@' + size;
    let png = thumbCache.get(key);
    if (!png) {
        const t = gmod.texture(name);
        if (!t) { res.writeHead(404); return res.end(); }
        const rgba = Buffer.from(t.rgba.buffer, t.rgba.byteOffset, t.rgba.length);
        const scale = size / Math.max(t.width, t.height);
        const tw = Math.max(1, Math.round(t.width * scale)), th = Math.max(1, Math.round(t.height * scale));
        png = encodePNG(tw, th, downsampleRGBA(rgba, t.width, t.height, tw, th));
        if (thumbCache.size >= 1200) thumbCache.delete(thumbCache.keys().next().value);
        thumbCache.set(key, png);
    }
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'public, max-age=86400' });
    res.end(png);
}
const meshCache = new Map(); // model -> packed binary buffer (or null = known-unparseable)
function handleModelMesh(res, url) {
    if (!gmod.status().mounted) { res.writeHead(503); return res.end(); }
    const model = String(url.searchParams.get('model') || '').toLowerCase();
    let packed = meshCache.get(model);
    if (packed === undefined) {
        const m = gmod.modelMesh(model);
        if (!m) packed = null;
        else {
            packed = Buffer.alloc(8 + m.numVerts * 32 + m.numIndices * 4);
            packed.writeUInt32LE(m.numVerts, 0); packed.writeUInt32LE(m.numIndices, 4);
            let o = 8;
            Buffer.from(m.positions.buffer, m.positions.byteOffset, m.numVerts * 12).copy(packed, o); o += m.numVerts * 12;
            Buffer.from(m.normals.buffer, m.normals.byteOffset, m.numVerts * 12).copy(packed, o); o += m.numVerts * 12;
            Buffer.from(m.uvs.buffer, m.uvs.byteOffset, m.numVerts * 8).copy(packed, o); o += m.numVerts * 8;
            Buffer.from(m.indices.buffer, m.indices.byteOffset, m.numIndices * 4).copy(packed, o);
        }
        if (meshCache.size >= 256) meshCache.delete(meshCache.keys().next().value);
        meshCache.set(model, packed);
    }
    if (!packed) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': packed.length, 'cache-control': 'public, max-age=86400' });
    res.end(packed);
}
function handleSpawnIcon(res, url) {
    if (!gmod.status().mounted) { res.writeHead(503); return res.end(); }
    const png = gmod.spawnIcon(url.searchParams.get('model') || '');
    if (!png) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'public, max-age=86400' });
    res.end(png);
}

function serveStatic(req, res, url) {
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    // generator.js and plate-catalog.json live in the project root
    let filePath;
    if (rel === '/generator.js' || rel === '/plate-catalog.json') filePath = path.join(ROOT, rel);
    else filePath = path.join(PUBLIC, path.normalize(rel));
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
    fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
        res.end(data);
    });
}

// ── Claude API generation (structured base-entry spec) ──────────────
const SPEC_SCHEMA = {
    type: 'object',
    properties: {
        name: { type: 'string', description: 'short filename-safe name' },
        widthCells: { type: 'integer', description: 'interior width in 11.86u cells, 6-12 (8 = ~95u, fits two players comfortably)' },
        heightCells: { type: 'integer', description: 'interior height in cells, 8-14 (9 = ~107u, over player head)' },
        lengthBlocks: { type: 'integer', description: 'total walking length in blocks, 2-16' },
        doors: { type: 'integer', description: 'fading-door panels, 1-2 (3 only if solo)' },
        holes: { type: 'integer', description: 'shooting holes, 0-8' },
        solo: { type: 'boolean', description: 'basing alone (allows 3 doors)' },
        wallColor: { type: 'array', items: { type: 'integer' }, description: 'wall RGB, 3 ints 0-255' },
        doorColor: { type: 'array', items: { type: 'integer' }, description: 'door RGB, 3 ints 0-255, must differ from walls' },
        wallMaterial: { type: 'string', description: 'GMod material name from the list, or "" for none' },
        doorMaterial: { type: 'string', description: 'GMod material name from the list, or "" for none' },
        signs: {
            type: 'array', description: 'optional KOS/keypad markers (0-4)',
            items: {
                type: 'object',
                properties: {
                    wall: { type: 'string', enum: ['left', 'right'] },
                    block: { type: 'integer', description: 'distance from mouth in blocks' },
                    kind: { type: 'string', enum: ['kos', 'keypad'] },
                    color: { type: 'array', items: { type: 'integer' } },
                },
                required: ['wall', 'block', 'kind', 'color'], additionalProperties: false,
            },
        },
        reasoning: { type: 'string', description: 'one short sentence on the design choices' },
    },
    required: ['name', 'widthCells', 'heightCells', 'lengthBlocks', 'doors', 'holes', 'solo', 'wallColor', 'doorColor', 'wallMaterial', 'doorMaterial', 'signs', 'reasoning'],
    additionalProperties: false,
};

function systemPrompt() {
    const mats = gmod.status().mounted ? gmod.promptListing() : '(no GMod materials mounted — leave materials as "")';
    return `You design Garry's Mod DarkRP base ENTRANCES. Output a single JSON spec matching the schema; the app builds the geometry from it out of PHX plates.

The entrance is a straight hallway (mouth at one end, base interior at the other) with fading-door panels across it and optional shooting holes in the walls. Follow these server rules:
- Interior must fit two players side by side easily (widthCells 8 ≈ 95u is comfortable; never below 6).
- Ceiling over player head, no head-peek (heightCells 9 ≈ 107u typical).
- Max 2 fading doors (3 only if solo). Doors span the full hallway (always map-door wide).
- Total walking length ≤ 16 blocks; keep entrances tight (3-7 blocks unless asked).
- Shooting holes: max 8, they read as 2x2 openings.
- Not blacked-out: door colour/material must clearly differ from walls.
- Level ground, no one-way props.

Pick wall + door materials from this GMod list when a material is wanted (else ""). Doors look best with a metal/door material, walls with concrete/combine:
${mats}

Choose sensible colours and dimensions for the user's description. Keep it simple and rule-legal.`;
}

async function handleAIGenerate(req, res) {
    const apiKey = process.env.ANTHROPIC_API_KEY || req.headers['x-be-key'];
    if (!apiKey) return sendJSON(res, 401, { error: { code: 'no_key', message: 'No Anthropic API key. Paste one in the AI panel or set ANTHROPIC_API_KEY.' } });

    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendJSON(res, 400, { error: { message: 'bad json' } }); }
    if (!body.prompt) return sendJSON(res, 400, { error: { message: 'prompt required' } });

    const isFable = MODEL === 'claude-fable-5';
    const payload = {
        model: MODEL, max_tokens: 8000, stream: true,
        system: [{ type: 'text', text: systemPrompt(), cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: String(body.prompt) }],
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: SPEC_SCHEMA } },
    };
    if (isFable) payload.fallbacks = [{ model: 'claude-opus-4-8' }];

    const headers = { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
    if (isFable) headers['anthropic-beta'] = 'server-side-fallback-2026-06-01';

    let upstream;
    try { upstream = await fetch(API_URL, { method: 'POST', headers, body: JSON.stringify(payload) }); }
    catch (e) { return sendJSON(res, 502, { error: { message: 'could not reach Anthropic: ' + e.message } }); }
    if (!upstream.ok) {
        let d = await upstream.text(); try { d = JSON.parse(d); } catch { d = { error: { message: d.slice(0, 300) } }; }
        return sendJSON(res, upstream.status, d);
    }

    // accumulate streamed text (the structured JSON) + watch stop_reason
    let text = '', stop = null, buf = '';
    const dec = new TextDecoder();
    try {
        for await (const chunk of upstream.body) {
            buf += dec.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
                const frame = buf.slice(0, i); buf = buf.slice(i + 2);
                const line = frame.split('\n').find(l => l.startsWith('data:'));
                if (!line) continue;
                let ev; try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
                if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') text += ev.delta.text;
                else if (ev.type === 'message_delta' && ev.delta?.stop_reason) stop = ev.delta.stop_reason;
            }
        }
    } catch (e) { return sendJSON(res, 502, { error: { message: 'stream error: ' + e.message } }); }

    if (stop === 'refusal') return sendJSON(res, 200, { error: { code: 'refusal', message: 'Claude declined this request.' } });
    let spec;
    try { spec = JSON.parse(text); } catch { return sendJSON(res, 502, { error: { message: 'Claude returned unparseable output.' } }); }
    sendJSON(res, 200, { spec, model: MODEL });
}

// dev: save a canvas snapshot so it can be inspected as an image file. Loopback-only —
// unauthenticated on a public deploy this would be an arbitrary-file-write endpoint.
async function handleSnap(req, res) {
    if (!isLocalRequest(req)) { res.writeHead(403); return res.end(); }
    try {
        const body = JSON.parse(await readBody(req));
        const b64 = String(body.dataUrl || '').replace(/^data:image\/png;base64,/, '');
        const out = path.join(ROOT, 'snap.png');
        fs.writeFileSync(out, Buffer.from(b64, 'base64'));
        sendJSON(res, 200, { ok: true, path: out, bytes: b64.length });
    } catch (e) { sendJSON(res, 400, { error: e.message }); }
}

// true for requests from this machine (dev server / the Electron shell talking to its own
// embedded server) — false for anyone reaching a publicly hosted instance over the internet
function isLocalRequest(req) {
    const ip = req.socket.remoteAddress || '';
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/snap') return handleSnap(req, res);
    if (req.method === 'POST' && url.pathname === '/api/ai/generate') return handleAIGenerate(req, res);
    if (req.method === 'GET' && url.pathname === '/api/ai/status') return sendJSON(res, 200, { model: MODEL, hasKey: Boolean(process.env.ANTHROPIC_API_KEY) });
    if (req.method === 'POST' && url.pathname === '/api/export/ad2') return handleExport(req, res);
    if (req.method === 'GET' && url.pathname === '/api/gmod/status') { const { dir, ...pub } = gmod.status(); return sendJSON(res, 200, pub); }
    if (req.method === 'GET' && url.pathname === '/api/gmod/materials') return sendJSON(res, 200, { materials: gmod.materials });
    if (req.method === 'POST' && url.pathname === '/api/gmod/dir') {
        // changes which GMod install the whole server mounts — loopback-only, otherwise any
        // visitor on a public deploy could reconfigure/break the app for every other visitor
        if (!isLocalRequest(req)) { res.writeHead(403); return res.end(); }
        return readBody(req).then(b => { let d = ''; try { d = JSON.parse(b).dir || ''; } catch {} sendJSON(res, 200, setGmodDir(process.cwd(), d || null)); });
    }
    if (req.method === 'GET' && url.pathname === '/api/gmod/tex') return handleTex(res, url);
    if (req.method === 'GET' && url.pathname === '/api/gmod/thumb') return handleThumb(res, url);
    if (req.method === 'GET' && url.pathname === '/api/gmod/spawnicon') return handleSpawnIcon(res, url);
    if (req.method === 'GET' && url.pathname === '/api/model/mesh') return handleModelMesh(res, url);
    if (req.method === 'GET' && url.pathname === '/api/models') return handleModels(res, url);
    if (req.method === 'GET' && url.pathname === '/api/model/info') return handleModelInfo(res, url);
    if (req.method === 'POST' && url.pathname === '/api/import/ad2') return handleImport(req, res);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    res.writeHead(405); res.end();
}).listen(PORT, () => {
    const g = initGmod(process.cwd());
    console.log(`Base-entry generator -> http://localhost:${PORT}`);
    console.log(g.mounted ? `[gmod] ${g.materials} materials from ${g.dir}` : `[gmod] not mounted: ${g.error || ''}`);
});
