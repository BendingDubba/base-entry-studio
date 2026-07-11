#!/usr/bin/env node
// Renders the app mascot (pink-eared cat) to build/icon.ico with zero deps.
// Rasterizes at 4x supersample, box-downsamples to 256, encodes PNG (zlib),
// and wraps it in a single-entry ICO (PNG-in-ICO, Vista+).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SS = 4, OUT = 256, W = OUT * SS;

// ── colours (match public/logo.svg) ─────────────────────────────────
const BG = [0x55, 0x30, 0x52], EAR = [0xee, 0x6d, 0x97], OUTLINE = [0x3f, 0x0f, 0x2d];
const HEAD = [0xb5, 0x5f, 0xa4], SQUIG = [0x7c, 0x4f, 0x86];

// geometry authored on the 64-unit logo grid, scaled to W
const S = W / 64;
const earL = [[9, 33], [15, 58], [29, 53]].map(p => [p[0] * S, p[1] * S]);
const earR = [[55, 33], [49, 58], [35, 53]].map(p => [p[0] * S, p[1] * S]);
const head = { cx: 32 * S, cy: 71 * S, rx: 28 * S, ry: 20 * S };
const squig = [[29, 59], [34, 54], [28, 56], [33, 51]].map(p => [p[0] * S, p[1] * S]);

function inTri(px, py, [a, b, c]) {
    const s = (p, q) => (px - q[0]) * (p[1] - q[1]) - (p[0] - q[0]) * (py - q[1]);
    const d1 = s(a, b), d2 = s(b, c), d3 = s(c, a);
    return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}
function distSeg(px, py, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}
function nearTriEdge(px, py, tri, w) {
    for (let i = 0; i < 3; i++) if (distSeg(px, py, tri[i], tri[(i + 1) % 3]) <= w) return true;
    return false;
}
function inRoundRect(px, py, r) {
    const x = Math.max(r - px, px - (W - r), 0), y = Math.max(r - py, py - (W - r), 0);
    return x * x + y * y <= r * r;
}

const img = Buffer.alloc(W * W * 4);
const rr = 13 * S, ow = 1.3 * S, sw = 0.85 * S;
for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
        let c = null, a = 255;
        if (!inRoundRect(x, y, rr)) { a = 0; c = [0, 0, 0]; }
        else {
            c = BG;
            if (inTri(x, y, earL) || inTri(x, y, earR)) c = EAR;
            if (nearTriEdge(x, y, earL, ow) || nearTriEdge(x, y, earR, ow)) c = OUTLINE;
            const hx = (x - head.cx) / head.rx, hy = (y - head.cy) / head.ry;
            if (hx * hx + hy * hy <= 1) {
                c = HEAD;
                for (let i = 0; i < 3; i++) if (distSeg(x, y, squig[i], squig[i + 1]) <= sw) { c = SQUIG; break; }
            }
        }
        const o = (y * W + x) * 4;
        img[o] = c[0]; img[o + 1] = c[1]; img[o + 2] = c[2]; img[o + 3] = a;
    }
}

// fractional box downsample from the W master to any size
function downsample(size) {
    const d = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) {
        const y0 = Math.floor(y * W / size), y1 = Math.max(y0 + 1, Math.floor((y + 1) * W / size));
        for (let x = 0; x < size; x++) {
            const x0 = Math.floor(x * W / size), x1 = Math.max(x0 + 1, Math.floor((x + 1) * W / size));
            let r = 0, g = 0, b = 0, a = 0, n = 0;
            for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
                const o = (yy * W + xx) * 4;
                r += img[o]; g += img[o + 1]; b += img[o + 2]; a += img[o + 3]; n++;
            }
            const o = (y * size + x) * 4;
            d[o] = r / n; d[o + 1] = g / n; d[o + 2] = b / n; d[o + 3] = a / n;
        }
    }
    return d;
}
const out = downsample(OUT);

// ── PNG encode ──────────────────────────────────────────────────────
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
function chunk(type, data) {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(OUT, 0); ihdr.writeUInt32BE(OUT, 4); ihdr[8] = 8; ihdr[9] = 6;
const raw = Buffer.alloc(OUT * (1 + OUT * 4));
for (let y = 0; y < OUT; y++) out.copy(raw, y * (1 + OUT * 4) + 1, y * OUT * 4, (y + 1) * OUT * 4);
const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]);

// ── ICO wrap: multi-size classic BMP-DIB entries (NSIS-compatible) ──
function bmpEntry(size) {
    const px = downsample(size);
    const maskStride = Math.ceil(size / 32) * 4; // 1-bit AND mask rows padded to 32 bits
    const data = Buffer.alloc(40 + size * size * 4 + maskStride * size);
    data.writeUInt32LE(40, 0);           // BITMAPINFOHEADER
    data.writeInt32LE(size, 4);
    data.writeInt32LE(size * 2, 8);      // height = XOR + AND masks
    data.writeUInt16LE(1, 12);           // planes
    data.writeUInt16LE(32, 14);          // bpp
    // BGRA rows, bottom-up
    for (let y = 0; y < size; y++) {
        const src = (size - 1 - y) * size * 4, dst = 40 + y * size * 4;
        for (let x = 0; x < size; x++) {
            data[dst + x * 4] = px[src + x * 4 + 2];     // B
            data[dst + x * 4 + 1] = px[src + x * 4 + 1]; // G
            data[dst + x * 4 + 2] = px[src + x * 4];     // R
            data[dst + x * 4 + 3] = px[src + x * 4 + 3]; // A
        }
    }
    // AND mask: all zero (alpha channel carries transparency)
    return data;
}
const sizes = [16, 24, 32, 48, 64, 128, 256];
const entries = sizes.map(bmpEntry);
const ico = Buffer.alloc(6 + sizes.length * 16 + entries.reduce((n, e) => n + e.length, 0));
ico.writeUInt16LE(0, 0); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(sizes.length, 4);
let off = 6 + sizes.length * 16;
sizes.forEach((s, i) => {
    const d = 6 + i * 16;
    ico[d] = s === 256 ? 0 : s; ico[d + 1] = s === 256 ? 0 : s;
    ico.writeUInt16LE(1, d + 4);              // planes
    ico.writeUInt16LE(32, d + 6);             // bpp
    ico.writeUInt32LE(entries[i].length, d + 8);
    ico.writeUInt32LE(off, d + 12);
    entries[i].copy(ico, off); off += entries[i].length;
});

const dir = path.join(__dirname, '..', 'build');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'icon.ico'), ico);
fs.writeFileSync(path.join(dir, 'icon.png'), png);
console.log(`icon.ico (${ico.length} bytes) + icon.png written to ${dir}`);
