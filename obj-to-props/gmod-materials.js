// GMod material bridge for the Electron box app (CommonJS).
// Auto-detects the GMod install (Steam registry + libraryfolders.vdf, with a
// persisted manual override), mounts the game's VPK archives, catalogs
// model-safe materials (VertexLitGeneric VMTs — the only ones a prop material
// override renders correctly in game), and decodes VTF -> raw RGBA for the
// 3D preview. Ported from vibecad/gmod.js.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── Steam / GMod detection ──────────────────────────────────────────

function steamRootCandidates() {
    const out = [];
    if (process.platform === 'win32') {
        try {
            const txt = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], {
                encoding: 'utf8', windowsHide: true,
            });
            const m = txt.match(/SteamPath\s+REG_SZ\s+(.+)/i);
            if (m) out.push(m[1].trim().replace(/\//g, '\\'));
        } catch { /* not installed / no registry access */ }
    }
    out.push(
        'C:\\Program Files (x86)\\Steam',
        'C:\\Program Files\\Steam',
        path.join(process.env.HOME || '', '.steam', 'steam'),
        path.join(process.env.HOME || '', '.local', 'share', 'Steam'),
    );
    return [...new Set(out.filter(Boolean))];
}

function steamLibraries() {
    const libs = new Set();
    for (const root of steamRootCandidates()) {
        if (!fs.existsSync(path.join(root, 'steamapps'))) continue;
        libs.add(root);
        const vdf = path.join(root, 'steamapps', 'libraryfolders.vdf');
        try {
            const txt = fs.readFileSync(vdf, 'utf8');
            for (const m of txt.matchAll(/"path"\s+"([^"]+)"/g)) {
                libs.add(m[1].replace(/\\\\/g, '\\'));
            }
        } catch { /* no extra libraries */ }
    }
    return [...libs];
}

function detectGmodDir() {
    for (const lib of steamLibraries()) {
        const dir = path.join(lib, 'steamapps', 'common', 'GarrysMod');
        if (fs.existsSync(path.join(dir, 'garrysmod', 'garrysmod_dir.vpk'))) return dir;
    }
    return null;
}

// ── VPK reader (Valve Pak v1/v2) ────────────────────────────────────

const VPK_SIGNATURE = 0x55aa1234;

class VPKReader {
    constructor(vpkDirPath) {
        this.vpkDirPath = vpkDirPath;
        this.basePath = vpkDirPath.replace(/_dir\.vpk$/i, '');
        this.files = new Map();
        this.headerSize = 0;
        this.treeSize = 0;
    }

    read() {
        const buffer = fs.readFileSync(this.vpkDirPath);
        let offset = 0;
        if (buffer.readUInt32LE(0) === VPK_SIGNATURE) {
            const version = buffer.readUInt32LE(4);
            this.treeSize = buffer.readUInt32LE(8);
            this.headerSize = version === 2 ? 28 : 12;
            offset = this.headerSize;
        }
        this._parseTree(buffer, offset);
        return this;
    }

    _readString(buffer, offset) {
        let end = offset;
        while (end < buffer.length && buffer[end] !== 0) end++;
        return buffer.slice(offset, end).toString('latin1');
    }

    _parseTree(buffer, offset) {
        while (offset < buffer.length) {
            const ext = this._readString(buffer, offset);
            offset += ext.length + 1;
            if (ext.length === 0) break;
            while (offset < buffer.length) {
                const dir = this._readString(buffer, offset);
                offset += dir.length + 1;
                if (dir.length === 0) break;
                while (offset < buffer.length) {
                    const filename = this._readString(buffer, offset);
                    offset += filename.length + 1;
                    if (filename.length === 0) break;

                    offset += 4; // crc
                    const preloadBytes = buffer.readUInt16LE(offset); offset += 2;
                    const archiveIndex = buffer.readUInt16LE(offset); offset += 2;
                    const entryOffset = buffer.readUInt32LE(offset); offset += 4;
                    const entryLength = buffer.readUInt32LE(offset); offset += 4;
                    offset += 2; // terminator

                    let preloadData = null;
                    if (preloadBytes > 0) {
                        preloadData = buffer.slice(offset, offset + preloadBytes);
                        offset += preloadBytes;
                    }

                    const fullPath = (dir === ' ' ? `${filename}.${ext}` : `${dir}/${filename}.${ext}`).toLowerCase();
                    this.files.set(fullPath, { preloadData, archiveIndex, offset: entryOffset, length: entryLength });
                }
            }
        }
    }

    readFile(filePath) {
        const entry = this.files.get(filePath.replace(/\\/g, '/').toLowerCase());
        if (!entry) return null;
        const parts = [];
        if (entry.preloadData) parts.push(entry.preloadData);
        if (entry.length > 0) {
            if (entry.archiveIndex === 0x7fff) {
                const dirBuffer = fs.readFileSync(this.vpkDirPath);
                const at = this.headerSize + this.treeSize + entry.offset;
                parts.push(dirBuffer.slice(at, at + entry.length));
            } else {
                const archivePath = `${this.basePath}_${String(entry.archiveIndex).padStart(3, '0')}.vpk`;
                if (!fs.existsSync(archivePath)) return null;
                const fd = fs.openSync(archivePath, 'r');
                const chunk = Buffer.alloc(entry.length);
                fs.readSync(fd, chunk, 0, entry.length, entry.offset);
                fs.closeSync(fd);
                parts.push(chunk);
            }
        }
        return parts.length ? Buffer.concat(parts) : Buffer.alloc(0);
    }
}

// ── VTF decoder (DXT1/3/5 + common uncompressed formats) -> RGBA ────

const FMT = {
    RGBA8888: 0, ABGR8888: 1, RGB888: 2, BGR888: 3, RGB565: 4, I8: 5, IA88: 6,
    A8: 8, ARGB8888: 11, BGRA8888: 12, DXT1: 13, DXT3: 14, DXT5: 15,
    BGRX8888: 16, BGR565: 17, DXT1_ONEBITALPHA: 20, NONE: 0xffffffff,
};

function imageSize(format, w, h) {
    switch (format) {
        case FMT.DXT1: case FMT.DXT1_ONEBITALPHA:
            return Math.max(1, (w + 3) >> 2) * Math.max(1, (h + 3) >> 2) * 8;
        case FMT.DXT3: case FMT.DXT5:
            return Math.max(1, (w + 3) >> 2) * Math.max(1, (h + 3) >> 2) * 16;
        case FMT.RGBA8888: case FMT.ABGR8888: case FMT.ARGB8888: case FMT.BGRA8888: case FMT.BGRX8888:
            return w * h * 4;
        case FMT.RGB888: case FMT.BGR888:
            return w * h * 3;
        case FMT.RGB565: case FMT.BGR565: case FMT.IA88:
            return w * h * 2;
        case FMT.I8: case FMT.A8:
            return w * h;
        default:
            return w * h * 4;
    }
}

function rgb565(c) {
    return [(((c >> 11) & 31) * 255 / 31) | 0, (((c >> 5) & 63) * 255 / 63) | 0, ((c & 31) * 255 / 31) | 0];
}

function lerp3(a, b, t) {
    return [(a[0] + (b[0] - a[0]) * t) | 0, (a[1] + (b[1] - a[1]) * t) | 0, (a[2] + (b[2] - a[2]) * t) | 0];
}

function decodeDXT(data, w, h, mode) {
    const rgba = new Uint8Array(w * h * 4);
    const bw = Math.max(1, (w + 3) >> 2), bh = Math.max(1, (h + 3) >> 2);
    let o = 0;
    for (let by = 0; by < bh; by++) {
        for (let bx = 0; bx < bw; bx++) {
            let alphas = null, alphaBitsLo = 0, alphaBitsHi = 0, a0 = 0, a1 = 0, dxt3a = null;
            if (mode === 5) {
                a0 = data[o]; a1 = data[o + 1];
                alphaBitsLo = data[o + 2] | (data[o + 3] << 8) | (data[o + 4] << 16);
                alphaBitsHi = data[o + 5] | (data[o + 6] << 8) | (data[o + 7] << 16);
                alphas = [a0, a1];
                if (a0 > a1) for (let i = 1; i <= 6; i++) alphas[i + 1] = ((7 - i) * a0 + i * a1) / 7 | 0;
                else {
                    for (let i = 1; i <= 4; i++) alphas[i + 1] = ((5 - i) * a0 + i * a1) / 5 | 0;
                    alphas[6] = 0; alphas[7] = 255;
                }
                o += 8;
            } else if (mode === 3) {
                dxt3a = [];
                for (let i = 0; i < 16; i++) {
                    const b = data[o + (i >> 1)];
                    dxt3a[i] = ((i & 1) ? (b >> 4) : (b & 15)) * 17;
                }
                o += 8;
            }

            const c0 = data[o] | (data[o + 1] << 8);
            const c1 = data[o + 2] | (data[o + 3] << 8);
            const bits = data[o + 4] | (data[o + 5] << 8) | (data[o + 6] << 16) | (data[o + 7] << 24);
            o += 8;

            const p0 = rgb565(c0), p1 = rgb565(c1);
            const colors = [p0, p1];
            let alpha3 = 255;
            if (mode !== 1 || c0 > c1) {
                colors[2] = lerp3(p0, p1, 1 / 3);
                colors[3] = lerp3(p0, p1, 2 / 3);
            } else {
                colors[2] = lerp3(p0, p1, 0.5);
                colors[3] = [0, 0, 0];
                alpha3 = 0;
            }

            for (let py = 0; py < 4; py++) {
                for (let px = 0; px < 4; px++) {
                    const x = bx * 4 + px, y = by * 4 + py;
                    if (x >= w || y >= h) continue;
                    const pi = py * 4 + px;
                    const ci = (bits >>> (pi * 2)) & 3;
                    const c = colors[ci];
                    const at = (y * w + x) * 4;
                    rgba[at] = c[0]; rgba[at + 1] = c[1]; rgba[at + 2] = c[2];
                    if (mode === 5) {
                        const bit = pi * 3;
                        const ai = bit < 24 ? (alphaBitsLo >>> bit) & 7 : (alphaBitsHi >>> (bit - 24)) & 7;
                        rgba[at + 3] = alphas[ai];
                    } else if (mode === 3) {
                        rgba[at + 3] = dxt3a[pi];
                    } else {
                        rgba[at + 3] = ci === 3 ? alpha3 : 255;
                    }
                }
            }
        }
    }
    return rgba;
}

function decodeUncompressed(data, w, h, format) {
    const n = w * h;
    const rgba = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
        let r = 128, g = 128, b = 128, a = 255;
        switch (format) {
            case FMT.RGBA8888: r = data[i * 4]; g = data[i * 4 + 1]; b = data[i * 4 + 2]; a = data[i * 4 + 3]; break;
            case FMT.ABGR8888: a = data[i * 4]; b = data[i * 4 + 1]; g = data[i * 4 + 2]; r = data[i * 4 + 3]; break;
            case FMT.ARGB8888: a = data[i * 4]; r = data[i * 4 + 1]; g = data[i * 4 + 2]; b = data[i * 4 + 3]; break;
            case FMT.BGRA8888: b = data[i * 4]; g = data[i * 4 + 1]; r = data[i * 4 + 2]; a = data[i * 4 + 3]; break;
            case FMT.BGRX8888: b = data[i * 4]; g = data[i * 4 + 1]; r = data[i * 4 + 2]; break;
            case FMT.RGB888: r = data[i * 3]; g = data[i * 3 + 1]; b = data[i * 3 + 2]; break;
            case FMT.BGR888: b = data[i * 3]; g = data[i * 3 + 1]; r = data[i * 3 + 2]; break;
            case FMT.RGB565: { const c = data[i * 2] | (data[i * 2 + 1] << 8); [r, g, b] = rgb565(c); break; }
            case FMT.BGR565: { const c = data[i * 2] | (data[i * 2 + 1] << 8); [b, g, r] = rgb565(c); break; }
            case FMT.I8: r = g = b = data[i]; break;
            case FMT.IA88: r = g = b = data[i * 2]; a = data[i * 2 + 1]; break;
            case FMT.A8: r = g = b = 255; a = data[i]; break;
            default: return null;
        }
        rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = a;
    }
    return rgba;
}

/** Decode a VTF buffer -> { width, height, rgba, hasAlpha } or null. */
function decodeVTF(buf) {
    if (!buf || buf.length < 80 || buf.readUInt32LE(0) !== 0x00465456) return null;
    const verMajor = buf.readUInt32LE(4);
    const verMinor = buf.readUInt32LE(8);
    const headerSize = buf.readUInt32LE(12);
    const width = buf.readUInt16LE(16);
    const height = buf.readUInt16LE(18);
    const frames = Math.max(1, buf.readUInt16LE(24));
    const format = buf.readUInt32LE(52);
    const mipmapCount = buf.readUInt8(56);
    const lowResFormat = buf.readUInt32LE(57);
    const lowResW = buf.readUInt8(61);
    const lowResH = buf.readUInt8(62);
    let depth = 1;
    if (verMajor > 7 || (verMajor === 7 && verMinor >= 2)) depth = Math.max(1, buf.readUInt16LE(63));
    if (!width || !height || width > 4096 || height > 4096) return null;

    let dataOffset = -1;
    if (verMajor > 7 || (verMajor === 7 && verMinor >= 3)) {
        const numResources = buf.readUInt32LE(68);
        for (let i = 0; i < numResources && 80 + i * 8 + 8 <= buf.length; i++) {
            const at = 80 + i * 8;
            const tag = buf[at] | (buf[at + 1] << 8) | (buf[at + 2] << 16);
            if (tag === 0x30) { dataOffset = buf.readUInt32LE(at + 4); break; }
        }
    }
    if (dataOffset < 0) {
        dataOffset = headerSize;
        if (lowResFormat !== FMT.NONE && lowResW > 0 && lowResH > 0) {
            dataOffset += imageSize(lowResFormat, lowResW, lowResH);
        }
    }

    for (let mip = mipmapCount - 1; mip > 0; mip--) {
        dataOffset += imageSize(format, Math.max(1, width >> mip), Math.max(1, height >> mip)) * frames * depth;
    }

    const size = imageSize(format, width, height);
    if (dataOffset + size > buf.length) return null;
    const data = buf.subarray(dataOffset, dataOffset + size);

    let rgba;
    if (format === FMT.DXT1 || format === FMT.DXT1_ONEBITALPHA) rgba = decodeDXT(data, width, height, 1);
    else if (format === FMT.DXT3) rgba = decodeDXT(data, width, height, 3);
    else if (format === FMT.DXT5) rgba = decodeDXT(data, width, height, 5);
    else rgba = decodeUncompressed(data, width, height, format);
    if (!rgba) return null;

    let hasAlpha = false;
    for (let i = 3; i < rgba.length; i += 4) {
        if (rgba[i] < 250) { hasAlpha = true; break; }
    }
    return { width, height, rgba, hasAlpha };
}

// ── Material catalog (model-safe VMTs only) ─────────────────────────

const CATEGORY_PREFIXES = {
    phoenix: ['materials/phoenix_storms/'],
    c17: ['materials/models/props_c17/'],
    combine: ['materials/models/props_combine/'],
    wasteland: ['materials/models/props_wasteland/'],
    interiors: ['materials/models/props_interiors/'],
    lab: ['materials/models/props_lab/'],
    junk: ['materials/models/props_junk/'],
    debris: ['materials/models/props_debris/'],
    buildings: ['materials/models/props_building_details/'],
    debug: ['materials/models/debug/'],
};

const SKIP = /(_normal|_bump|ssbump|_height|exponent|_mask|_detail|_dudv|refract|envmap|selfillum|_spec|lightwarp|\.360\.|_wvt|blendmodulate|halflambert|tooltexture|_skybox|breakable)/;

// only these shaders survive a prop material override in game
const MODEL_SHADERS = new Set(['vertexlitgeneric']);

function parseVMT(text) {
    if (!text) return null;
    const head = text.slice(0, text.indexOf('{') >= 0 ? text.indexOf('{') : 200);
    const shaderMatch = head.match(/"?([A-Za-z_][A-Za-z0-9_]*)"?/);
    if (!shaderMatch) return null;
    const shader = shaderMatch[1].toLowerCase();
    const baseMatch = text.match(/"?\$basetexture"?\s+"?([^"\r\n]+?)"?\s*$/im);
    return {
        shader,
        baseTexture: baseMatch ? baseMatch[1].trim().replace(/\\/g, '/').toLowerCase() : null,
    };
}

class GmodMount {
    constructor() {
        this.dir = null;
        this.source = null;
        this.vpks = [];
        this.materials = [];       // [{ name, category }]
        this.byName = new Map();   // name -> basetexture path
        this.texCache = new Map();
        this.error = null;
    }

    status() {
        return {
            dir: this.dir,
            source: this.source,
            mounted: this.vpks.length > 0,
            materials: this.materials.length,
            error: this.error,
            categories: [...new Set(this.materials.map((m) => m.category))],
        };
    }

    mount(dir, source) {
        this.dir = dir;
        this.source = source;
        this.vpks = [];
        this.materials = [];
        this.byName.clear();
        this.texCache.clear();
        this.error = null;
        if (!dir) {
            this.error = 'No Garry\'s Mod install found - set the directory manually.';
            return this.status();
        }

        const candidates = [
            path.join(dir, 'garrysmod', 'garrysmod_dir.vpk'),
            path.join(dir, 'sourceengine', 'hl2_textures_dir.vpk'),
            path.join(dir, 'sourceengine', 'hl2_misc_dir.vpk'),
        ];
        for (const vpkPath of candidates) {
            if (!fs.existsSync(vpkPath)) continue;
            try {
                this.vpks.push(new VPKReader(vpkPath).read());
            } catch (e) {
                console.warn(`[gmod] failed to read ${vpkPath}: ${e.message}`);
            }
        }
        if (this.vpks.length === 0) {
            this.error = `No VPK archives found under ${dir}`;
            return this.status();
        }

        this._scanMaterials();
        console.log(`[gmod] mounted ${this.vpks.length} VPKs from ${dir} - ${this.materials.length} materials`);
        return this.status();
    }

    _readAnyVpk(filePath) {
        for (const v of this.vpks) {
            const buf = v.readFile(filePath);
            if (buf) return buf;
        }
        return null;
    }

    _scanMaterials() {
        const seen = new Set();
        for (const vpk of this.vpks) {
            for (const filePath of vpk.files.keys()) {
                if (!filePath.endsWith('.vmt') || SKIP.test(filePath)) continue;
                for (const [category, prefixes] of Object.entries(CATEGORY_PREFIXES)) {
                    if (!prefixes.some((p) => filePath.startsWith(p))) continue;
                    const name = filePath.slice('materials/'.length, -'.vmt'.length);
                    if (seen.has(name)) break;
                    seen.add(name);

                    const vmt = parseVMT(vpk.readFile(filePath) && vpk.readFile(filePath).toString('latin1'));
                    if (!vmt || !MODEL_SHADERS.has(vmt.shader) || !vmt.baseTexture) break;
                    if (!this._readAnyVpk(`materials/${vmt.baseTexture}.vtf`)) break;

                    this.materials.push({ name, category });
                    this.byName.set(name, vmt.baseTexture);
                    break;
                }
            }
        }
        this.materials.sort((a, b) => a.name.localeCompare(b.name));
    }

    /** Decode one material's base texture by catalog name; caches the last 48. */
    texture(name) {
        const key = String(name || '').replace(/\\/g, '/').toLowerCase()
            .replace(/^materials\//, '').replace(/\.(vmt|vtf)$/, '');
        if (this.texCache.has(key)) return this.texCache.get(key);

        let vtfPath = this.byName.get(key);
        if (!vtfPath) {
            const raw = this._readAnyVpk(`materials/${key}.vmt`);
            const vmt = parseVMT(raw && raw.toString('latin1'));
            vtfPath = (vmt && vmt.baseTexture) || key;
        }

        const buf = this._readAnyVpk(`materials/${vtfPath}.vtf`);
        if (!buf) return null;

        const decoded = decodeVTF(buf);
        if (!decoded) return null;
        if (this.texCache.size >= 48) {
            this.texCache.delete(this.texCache.keys().next().value);
        }
        this.texCache.set(key, decoded);
        return decoded;
    }

    /** Is this a real, model-safe catalog material? (export guard) */
    has(name) {
        const key = String(name || '').replace(/\\/g, '/').toLowerCase()
            .replace(/^materials\//, '').replace(/\.(vmt|vtf)$/, '');
        return this.byName.has(key);
    }

    /** Search .mdl model paths in the mounted VPKs (for placing any prop). */
    listModels(filter = '', limit = 300) {
        const f = String(filter || '').replace(/\\/g, '/').toLowerCase();
        const seen = new Set(); const out = [];
        for (const vpk of this.vpks) {
            for (const key of vpk.files.keys()) {
                if (!key.endsWith('.mdl') || !key.startsWith('models/')) continue;
                if (f && !key.includes(f)) continue;
                if (seen.has(key)) continue;
                seen.add(key); out.push(key);
                if (out.length >= limit) return out.sort();
            }
        }
        return out.sort();
    }

    /** Read a model's bounding box + centre from its studiohdr (any prop). */
    modelHull(model) {
        let p = String(model || '').replace(/\\/g, '/').toLowerCase();
        if (!p.startsWith('models/')) p = 'models/' + p;
        if (!p.endsWith('.mdl')) p += '.mdl';
        const buf = this._readAnyVpk(p);
        if (!buf || buf.length < 152) return null;
        const f = (o) => buf.readFloatLE(o);
        const hmin = [f(104), f(108), f(112)], hmax = [f(116), f(120), f(124)];
        const vmin = [f(128), f(132), f(136)], vmax = [f(140), f(144), f(148)];
        const view = (vmax[0] - vmin[0]) > 1 && (vmax[1] - vmin[1]) > 1 && (vmax[2] - vmin[2]) > 1;
        const mn = view ? vmin : hmin, mx = view ? vmax : hmax;
        const dims = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
        const center = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
        if (dims.some(d => !Number.isFinite(d) || d <= 0 || d > 8192)) return null;
        return { model: p, w: +dims[0].toFixed(2), l: +dims[1].toFixed(2), t: +dims[2].toFixed(2), center: center.map(c => +c.toFixed(2)) };
    }

    /** Real render mesh for a model: LOD0 verts (VVD) + triangles (VTX).
     *  Returns { numVerts, numIndices, positions, normals, uvs, indices } or null. */
    modelMesh(model) {
        let p = String(model || '').replace(/\\/g, '/').toLowerCase();
        if (!p.startsWith('models/')) p = 'models/' + p;
        if (!p.endsWith('.mdl')) p += '.mdl';
        try {
            const mdl = this._readAnyVpk(p);
            if (!mdl || mdl.length < 240) return null;
            const numBodyParts = mdl.readInt32LE(232), bodyPartIndex = mdl.readInt32LE(236);
            if (numBodyParts <= 0 || numBodyParts > 64) return null;

            // VVD: LOD0 vertices (with fixup table applied)
            const vvd = this._readAnyVpk(p.replace(/\.mdl$/, '.vvd'));
            if (!vvd || vvd.readInt32LE(0) !== 0x56534449) return null; // 'IDSV'
            const numFixups = vvd.readInt32LE(48);
            const fixupStart = vvd.readInt32LE(52), vertStart = vvd.readInt32LE(56);
            const lod0Count = vvd.readInt32LE(16);
            let order = []; // [srcVertexId, count] runs in LOD0 order
            if (numFixups > 0) {
                for (let i = 0; i < numFixups; i++) {
                    const o = fixupStart + i * 12;
                    if (vvd.readInt32LE(o) < 0) continue;
                    order.push([vvd.readInt32LE(o + 4), vvd.readInt32LE(o + 8)]);
                }
            } else order.push([0, lod0Count]);
            let total = 0; for (const [, n] of order) total += n;
            if (total <= 0 || total > 500000) return null;
            const positions = new Float32Array(total * 3), normals = new Float32Array(total * 3), uvs = new Float32Array(total * 2);
            let vi = 0;
            for (const [src, n] of order) {
                for (let k = 0; k < n; k++) {
                    const o = vertStart + (src + k) * 48;
                    if (o + 48 > vvd.length) return null;
                    positions[vi * 3] = vvd.readFloatLE(o + 16); positions[vi * 3 + 1] = vvd.readFloatLE(o + 20); positions[vi * 3 + 2] = vvd.readFloatLE(o + 24);
                    normals[vi * 3] = vvd.readFloatLE(o + 28); normals[vi * 3 + 1] = vvd.readFloatLE(o + 32); normals[vi * 3 + 2] = vvd.readFloatLE(o + 36);
                    uvs[vi * 2] = vvd.readFloatLE(o + 40); uvs[vi * 2 + 1] = 1 - vvd.readFloatLE(o + 44);
                    vi++;
                }
            }

            // VTX: triangle strips/lists per body part -> model 0 -> LOD0
            let vtx = null;
            for (const ext of ['.dx90.vtx', '.dx80.vtx', '.sw.vtx']) {
                vtx = this._readAnyVpk(p.replace(/\.mdl$/, ext));
                if (vtx) break;
            }
            if (!vtx || vtx.readInt32LE(0) !== 7) return null;
            if (vtx.readInt32LE(28) !== numBodyParts) return null;
            const vtxBodyStart = vtx.readInt32LE(32);
            const indices = [];
            for (let bp = 0; bp < numBodyParts; bp++) {
                const mdlBp = bodyPartIndex + bp * 16;
                const numModels = mdl.readInt32LE(mdlBp + 4), modelIndex = mdl.readInt32LE(mdlBp + 12);
                if (numModels <= 0) continue;
                const mdlModel = mdlBp + modelIndex; // model 0 = default bodygroup
                const numMeshes = mdl.readInt32LE(mdlModel + 72), meshIndex = mdl.readInt32LE(mdlModel + 76);
                const modelVertStart = mdl.readInt32LE(mdlModel + 84) / 48;

                const vtxBp = vtxBodyStart + bp * 8;
                const vtxModel = vtxBp + vtx.readInt32LE(vtxBp + 4); // model 0
                const vtxLod = vtxModel + vtx.readInt32LE(vtxModel + 4); // LOD 0
                const vtxNumMeshes = vtx.readInt32LE(vtxLod), vtxMeshStart = vtxLod + vtx.readInt32LE(vtxLod + 4);
                for (let m = 0; m < Math.min(numMeshes, vtxNumMeshes); m++) {
                    const meshVertOffset = mdl.readInt32LE(mdlModel + meshIndex + m * 116 + 12);
                    const base = modelVertStart + meshVertOffset;
                    const vtxMesh = vtxMeshStart + m * 9;
                    const numSG = vtx.readInt32LE(vtxMesh), sgStart = vtxMesh + vtx.readInt32LE(vtxMesh + 4);
                    for (let s = 0; s < numSG; s++) {
                        const sg = sgStart + s * 25;
                        const sgVerts = sg + vtx.readInt32LE(sg + 4);
                        const numIdx = vtx.readInt32LE(sg + 8), sgIdx = sg + vtx.readInt32LE(sg + 12);
                        const numStrips = vtx.readInt32LE(sg + 16), stripStart = sg + vtx.readInt32LE(sg + 20);
                        const globalOf = (i16) => {
                            const orig = vtx.readUInt16LE(sgVerts + i16 * 9 + 4);
                            return base + orig;
                        };
                        for (let st = 0; st < numStrips; st++) {
                            const strip = stripStart + st * 27;
                            const nIdx = vtx.readInt32LE(strip), idxOff = vtx.readInt32LE(strip + 4);
                            const flags = vtx.readUInt8(strip + 18);
                            const rd = (i) => vtx.readUInt16LE(sgIdx + (idxOff + i) * 2);
                            if (flags & 1) { // trilist
                                for (let i = 0; i + 2 < nIdx; i += 3) indices.push(globalOf(rd(i)), globalOf(rd(i + 2)), globalOf(rd(i + 1)));
                            } else if (flags & 2) { // tristrip
                                for (let i = 0; i + 2 < nIdx; i++) {
                                    const a = globalOf(rd(i)), b = globalOf(rd(i + 1)), c = globalOf(rd(i + 2));
                                    if (a === b || b === c || a === c) continue;
                                    if (i % 2 === 0) indices.push(a, c, b); else indices.push(a, b, c);
                                }
                            }
                        }
                    }
                }
            }
            if (!indices.length || indices.length > 3000000) return null;
            for (const i of indices) if (i < 0 || i >= total) return null;
            return { numVerts: total, numIndices: indices.length, positions, normals, uvs, indices: new Uint32Array(indices) };
        } catch { return null; }
    }

    /** The game's own pre-rendered spawnmenu icon for a model (PNG buffer). */
    spawnIcon(model) {
        let p = String(model || '').replace(/\\/g, '/').toLowerCase();
        if (!p.startsWith('models/')) p = 'models/' + p;
        p = p.replace(/\.mdl$/, '');
        if (p.includes('..')) return null;
        if (this.dir) {
            const loose = path.join(this.dir, 'garrysmod', 'materials', 'spawnicons', ...(p.split('/'))) + '.png';
            try { return fs.readFileSync(loose); } catch { /* not generated locally */ }
        }
        return this._readAnyVpk(`materials/spawnicons/${p}.png`);
    }

    /** Compact material listing for the system prompt, capped per category. */
    promptListing(perCategory = 26) {
        const byCat = new Map();
        for (const m of this.materials) {
            if (!byCat.has(m.category)) byCat.set(m.category, []);
            byCat.get(m.category).push(m.name);
        }
        const lines = [];
        for (const [cat, names] of byCat) {
            const pick = names.length <= perCategory ? names : sample(names, perCategory);
            lines.push(`${cat}: ${pick.join(', ')}`);
        }
        return lines.join('\n');
    }
}

function sample(arr, n) {
    const out = [];
    const step = arr.length / n;
    for (let i = 0; i < n; i++) out.push(arr[Math.floor(i * step)]);
    return out;
}

const gmod = new GmodMount();

const CONFIG_FILE = 'gmod-config.json';
function configPath(configDir) { return path.join(configDir, CONFIG_FILE); }
function readConfig(configDir) {
    try { return JSON.parse(fs.readFileSync(configPath(configDir), 'utf8')); }
    catch { return {}; }
}
function writeConfig(configDir, cfg) {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configPath(configDir), JSON.stringify(cfg, null, 2));
}

/** Mount from config override or auto-detection. */
function initGmod(configDir) {
    const override = readConfig(configDir).gmodDir;
    if (override && fs.existsSync(override)) return gmod.mount(override, 'manual');
    return gmod.mount(detectGmodDir(), 'detected');
}

/** Set/clear the manual GMod directory and re-mount. */
function setGmodDir(configDir, dir) {
    const cfg = readConfig(configDir);
    if (dir) {
        let root = dir;
        if (!fs.existsSync(path.join(root, 'garrysmod', 'garrysmod_dir.vpk'))) {
            const nested = path.join(root, 'steamapps', 'common', 'GarrysMod');
            if (fs.existsSync(path.join(nested, 'garrysmod', 'garrysmod_dir.vpk'))) root = nested;
            else return { ...gmod.status(), error: `No garrysmod_dir.vpk under ${dir}` };
        }
        cfg.gmodDir = root;
        writeConfig(configDir, cfg);
        return gmod.mount(root, 'manual');
    }
    delete cfg.gmodDir;
    writeConfig(configDir, cfg);
    return gmod.mount(detectGmodDir(), 'detected');
}

module.exports = { gmod, initGmod, setGmodDir, detectGmodDir, decodeVTF };
