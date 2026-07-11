// GMod Prop Catalog - dimensions and origin offsets measured from the real
// MDL hulls in garrysmod_dir.vpk (see phx-hull-data.json).
//
// The true PHX grid unit is 47.45/4 = 11.8625 Source units, NOT 12: a "1x"
// block segment is 47.45 units. The pipeline works on a clean nominal
// 12-unit grid and everything is scaled by SCALE = 11.8625/12 when entities
// are emitted, so exported props tile exactly in game.
//
// Some models also have their origin off the visual center (31 of 116);
// each oriented entry carries the rotated world-space offset so the packer
// can place the VISUAL box where it wants it.

const HULL = require('./phx-hull-data.json');

const PHX_UNIT = 47.45 / 4;   // true quarter-block edge in Source units
const NOMINAL = 12;           // pipeline grid unit
const SCALE = PHX_UNIT / NOMINAL;
const UNIT = 48;              // legacy nominal PHX cube edge

// ── Blocks from measured hull data ─────────────────────────────────
// nominal dims = quarter-block counts * 12 (this corrects catalog entries
// whose axes were swapped, e.g. cube2x1x1 is really 48x96x48);
// center = visual-center offset from the model origin (model space, real units)
const BLOCKS = Object.entries(HULL).map(([model, d]) => ({
    model,
    sx: d.q[0] * NOMINAL,
    sy: d.q[1] * NOMINAL,
    sz: d.q[2] * NOMINAL,
    center: [
        d.cq[0] * PHX_UNIT / 2,
        d.cq[1] * PHX_UNIT / 2,
        d.cq[2] * PHX_UNIT / 2
    ]
}));

// ── Source-engine rotation ──────────────────────────────────────────
// AngleMatrix: R = Rz(yaw) * Ry(pitch) * Rx(roll); columns are the images
// of local x (forward), y (left), z (up).
function angleMatrix(pitch, yaw, roll) {
    const d2r = Math.PI / 180;
    const sy = Math.sin(yaw * d2r), cy = Math.cos(yaw * d2r);
    const sp = Math.sin(pitch * d2r), cp = Math.cos(pitch * d2r);
    const sr = Math.sin(roll * d2r), cr = Math.cos(roll * d2r);
    return [
        [cp * cy, sr * sp * cy - cr * sy, cr * sp * cy + sr * sy],
        [cp * sy, sr * sp * sy + cr * cy, cr * sp * sy - sr * cy],
        [-sp,     sr * cp,               cr * cp]
    ];
}

function rotateVec(m, v) {
    return [
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2]
    ];
}

// Dimension permutations with the Source-engine angles that realize them.
// A prop with native dims (a,b,c) rotated by Angle(pitch,yaw,roll) occupies
// world dims per the matrix above:
//   (a,b,c) identity          -> ( 0,  0,  0)
//   (b,a,c) yaw 90            -> ( 0, 90,  0)
//   (c,b,a) pitch 90          -> (90,  0,  0)
//   (a,c,b) roll 90           -> ( 0,  0, 90)
//   (b,c,a) pitch 90, roll 90 -> (90,  0, 90)
//   (c,a,b) yaw 90, roll 90   -> ( 0, 90, 90)
function permutations(b) {
    return [
        [b.sx, b.sy, b.sz, 0, 0, 0],
        [b.sy, b.sx, b.sz, 0, 90, 0],
        [b.sz, b.sy, b.sx, 90, 0, 0],
        [b.sx, b.sz, b.sy, 0, 0, 90],
        [b.sy, b.sz, b.sx, 90, 0, 90],
        [b.sz, b.sx, b.sy, 0, 90, 90],
    ];
}

// Exact lookup: "WxLxH" key (nominal world dims) -> prop + rotation + offset.
// Identity orientations are inserted first so unrotated props win ties.
const BLOCK_LOOKUP = new Map();
// Every unique (model, world dims) orientation, for the packing search.
const ORIENTED_BLOCKS = [];

for (const b of BLOCKS) {
    const seen = new Set();
    for (const [sx, sy, sz, p, y, r] of permutations(b)) {
        const key = `${sx}_${sy}_${sz}`;
        if (seen.has(key)) continue; // same world dims, keep simplest rotation
        seen.add(key);

        // world-space offset of the visual center from the entity origin
        // for this orientation (real Source units)
        const offset = rotateVec(angleMatrix(p, y, r), b.center)
            .map(v => Math.abs(v) < 1e-9 ? 0 : v);

        const entry = {
            model: b.model,
            sx, sy, sz,
            pitch: p, yaw: y, roll: r,
            offset,
            volume: sx * sy * sz
        };
        ORIENTED_BLOCKS.push(entry);
        if (!BLOCK_LOOKUP.has(key)) BLOCK_LOOKUP.set(key, entry);
    }
}

// Largest volume first so the packing search can stop at the first fit.
ORIENTED_BLOCKS.sort((a, b) => b.volume - a.volume);

/**
 * Find the largest prop (in any 90-degree orientation) that fits entirely
 * within the given box dimensions (nominal units).
 * @returns {{ model, sx, sy, sz, pitch, yaw, roll, offset } | null}
 */
function findLargestFittingProp(sx, sy, sz) {
    // Exact match beats everything (identity rotation preferred by insertion order)
    const exact = BLOCK_LOOKUP.get(`${sx}_${sy}_${sz}`);
    if (exact) return exact;

    for (const entry of ORIENTED_BLOCKS) {
        if (entry.sx <= sx && entry.sy <= sy && entry.sz <= sz) return entry;
    }
    return null;
}

/**
 * Legacy helper: best single block for given dimensions (fit-within).
 */
function findBestBlock(sx, sy, sz) {
    return findLargestFittingProp(sx, sy, sz);
}

/**
 * Get the smallest available block
 */
function getSmallestBlock() {
    return BLOCK_LOOKUP.get('12_12_12');
}

module.exports = {
    BLOCKS,
    BLOCK_LOOKUP,
    ORIENTED_BLOCKS,
    findLargestFittingProp,
    findBestBlock,
    getSmallestBlock,
    angleMatrix,
    rotateVec,
    UNIT,
    PHX_UNIT,
    NOMINAL,
    SCALE
};
