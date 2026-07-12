// GMod base-entry generator.
// Produces a rule-compliant base ENTRANCE (hallway) out of real PHX plates:
// floor, ceiling, two side walls, marked fading-door panels across the hall,
// and shooting holes. Emits explicit placed props (model + Source pos/angle),
// NOT voxelized cubes — walls are thin plate panels like a real base.
//
// Isomorphic: works in Node (export) and the browser (render). Pass the plate
// catalog (baseentry/plate-catalog.json) in.
//
// Coordinates: Source engine. +X = into the base (walking direction),
// +Y = left, +Z = up. Ground at z = 0. Entrance mouth at x = 0.

const SCALE = 47.45 / 48;   // real Source units per nominal unit
const CELL = 12;            // nominal units per grid cell (a PHX quarter)
const CELL_W = CELL * SCALE; // world units per cell = 11.8625
const BLOCK = 47.45;        // one "block" = cube1x1x1 edge (rules use blocks)
const PLAYER_W = 32;        // player hull width
const PLATE_T = 3;          // plate thickness (world)

// ── Source AngleMatrix (columns = images of local x,y,z) ────────────
function angleMatrix(pitch, yaw, roll) {
    const d = Math.PI / 180;
    const sy = Math.sin(yaw * d), cy = Math.cos(yaw * d);
    const sp = Math.sin(pitch * d), cp = Math.cos(pitch * d);
    const sr = Math.sin(roll * d), cr = Math.cos(roll * d);
    return [
        [cp * cy, sr * sp * cy - cr * sy, cr * sp * cy + sr * sy],
        [cp * sy, sr * sp * sy + cr * cy, cr * sp * sy - sr * cy],
        [-sp, sr * cp, cr * cp],
    ];
}
function rot(m, v) {
    return [
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
    ];
}

// For each slab normal, the two Source angles that place a plate with its
// long dims mapped (w->U, l->V) or (w->V, l->U). U/V are the slab's big axes.
const FRAMES = {
    // normal +Z (floor/ceiling): U = X, V = Y
    z: { wU: [0, 0, 0], wV: [0, 90, 0] },
    // normal +Y (side wall): U = X (length), V = Z (height)
    y: { wU: [0, 0, 90], wV: [90, 0, 90] },
    // normal +X (end wall / door panel): U = Y (width), V = Z (height)
    x: { wU: [0, 90, 90], wV: [90, 0, 0] },
};

// ── plate lookup ────────────────────────────────────────────────────
function buildPlateSet(catalog) {
    // nominal cell footprint for every simple rectangular plate
    const tiles = [];
    for (const [name, p] of Object.entries(catalog.plates)) {
        const cw = Math.round((p.w * 48 / 47.45) / CELL);
        const ch = Math.round((p.l * 48 / 47.45) / CELL);
        if (cw < 1 || ch < 1) continue;
        // skip odd shapes; keep clean rectangles
        if (/trap|round|tri/.test(name)) continue;
        tiles.push({ model: p.model, cw, ch, center: p.center || [0, 0, 0], area: cw * ch });
    }
    tiles.sort((a, b) => b.area - a.area);
    return tiles;
}

// largest plate that fits within (u x v) cells, either orientation
function pickPlate(tiles, u, v) {
    for (const t of tiles) {
        if (t.cw <= u && t.ch <= v) return { t, cw: t.cw, ch: t.ch, swap: false };
        if (t.ch <= u && t.cw <= v) return { t, cw: t.ch, ch: t.cw, swap: true };
    }
    return null;
}

// Guillotine-fill a (cols x rows) cell rectangle with plates.
// Returns [{ t, swap, c0, r0, cw, ch }] (cell coords, no gaps/overlaps).
function fillRect(tiles, cols, rows) {
    const out = [];
    const stack = [{ c: 0, r: 0, w: cols, h: rows }];
    let guard = 0;
    while (stack.length && guard++ < 100000) {
        const b = stack.pop();
        if (b.w < 1 || b.h < 1) continue;
        const pick = pickPlate(tiles, b.w, b.h);
        if (!pick) continue;
        out.push({ t: pick.t, swap: pick.swap, c0: b.c, r0: b.r, cw: pick.cw, ch: pick.ch });
        // guillotine remainder (disjoint)
        if (b.w - pick.cw >= 1) stack.push({ c: b.c + pick.cw, r: b.r, w: b.w - pick.cw, h: pick.ch });
        if (b.h - pick.ch >= 1) stack.push({ c: b.c, r: b.r + pick.ch, w: b.w, h: b.h - pick.ch });
    }
    return out;
}

// ── slab -> plate props ─────────────────────────────────────────────
// A slab is a thin rectangular region. Give its min corner in world, the U/V
// world axes ('x'|'y'|'z' each +/-), extents Uw/Vw (world), the thin axis
// world position (center), and the normal key ('x'|'y'|'z').
function realizeSlab(slab, tiles, style) {
    const props = [];
    const cols = Math.max(1, Math.round(slab.Uw / CELL_W));
    const rows = Math.max(1, Math.round(slab.Vw / CELL_W));
    const holeCells = slab.holes || []; // [{c0,r0,cw,ch}] in cell coords to skip

    // build a filled grid minus holes, then greedy-mesh filled cells into
    // maximal rectangles, then guillotine each with plates
    const filled = Array.from({ length: rows }, () => new Array(cols).fill(true));
    for (const h of holeCells) {
        for (let r = h.r0; r < h.r0 + h.ch; r++)
            for (let c = h.c0; c < h.c0 + h.cw; c++)
                if (r >= 0 && r < rows && c >= 0 && c < cols) filled[r][c] = false;
    }
    const used = Array.from({ length: rows }, () => new Array(cols).fill(false));
    const rects = [];
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            if (!filled[r][c] || used[r][c]) continue;
            let w = 1;
            while (c + w < cols && filled[r][c + w] && !used[r][c + w]) w++;
            let h = 1;
            grow: while (r + h < rows) {
                for (let cc = c; cc < c + w; cc++) if (!filled[r + h][cc] || used[r + h][cc]) break grow;
                h++;
            }
            for (let rr = r; rr < r + h; rr++) for (let cc = c; cc < c + w; cc++) used[rr][cc] = true;
            rects.push({ c, r, w, h });
        }
    }

    const frame = FRAMES[slab.n];
    for (const rect of rects) {
        for (const tile of fillRect(tiles, rect.w, rect.h)) {
            const c0 = rect.c + tile.c0, r0 = rect.r + tile.r0;
            // tile occupies cells [c0..c0+cw) x [r0..r0+ch) in U(cols) x V(rows)
            const uCenterCells = c0 + tile.cw / 2;
            const vCenterCells = r0 + tile.ch / 2;
            const uW = uCenterCells * CELL_W;
            const vW = vCenterCells * CELL_W;
            // world position from slab min + U/V axes + thin center
            const pos = slab.origin.slice();
            addAxis(pos, slab.U, uW);
            addAxis(pos, slab.V, vW);
            const vcenter = pos.slice(); // visual box center (for render)
            // world box dims (for render / bounds)
            const wdims = [0, 0, 0];
            setAxisLen(wdims, slab.U, tile.cw * CELL_W);
            setAxisLen(wdims, slab.V, tile.ch * CELL_W);
            setAxisLen(wdims, '+' + slab.n, PLATE_T);
            // angle: plate w->U or w->V
            const angle = tile.swap ? frame.wV : frame.wU;
            // model-center offset (rotate local center into world)
            const off = rot(angleMatrix(angle[0], angle[1], angle[2]), tile.t.center);
            props.push({
                model: tile.t.model,
                pos: [pos[0] - off[0], pos[1] - off[1], pos[2] - off[2]],
                angle: angle.slice(),
                vcenter,
                wdims,
                color: style.color,
                material: style.material || null,
                skin: style.skin || 0,
                role: slab.role,
            });
        }
    }
    return props;
}

function addAxis(pos, axis, dist) {
    const i = { x: 0, y: 1, z: 2 }[axis[1]];
    pos[i] += (axis[0] === '-' ? -dist : dist);
}
function setAxisLen(dims, axis, len) {
    dims[{ x: 0, y: 1, z: 2 }[axis[1]]] = len;
}

// ── the generator ───────────────────────────────────────────────────
function clampInt(v, lo, hi, def) {
    v = Math.round(Number(v));
    if (!Number.isFinite(v)) return def;
    return Math.max(lo, Math.min(hi, v));
}

/**
 * @param {object} catalog  plate-catalog.json
 * @param {object} opts
 *   widthCells   hallway interior width in cells (default 8 = ~95u, 2 players)
 *   heightCells  interior height in cells (default 9 = ~107u)
 *   lengthBlocks total walking length in blocks (<=16)
 *   doors        number of fading-door panels (1..3)
 *   holes        number of shooting holes (0..8)
 *   wallColor / doorColor  [r,g,b] 0-255
 *   wallMaterial / doorMaterial  gmod material names (optional)
 *   wallSkin / doorSkin  model skin index 0-4 (optional, default 0 = "Basic")
 *   roof         build a ceiling slab (default true)
 *   reinforced   double up the wall plates for a thicker-looking wall (default false)
 */
function generateEntry(catalog, opts = {}) {
    const tiles = buildPlateSet(catalog);

    const widthCells = clampInt(opts.widthCells, 6, 16, 8);   // 6 cells = 71u (min 2-player), 8 = 95u comfy
    const heightCells = clampInt(opts.heightCells, 8, 16, 9);  // 9 cells ~107u (over player height, no head-peek)
    const lengthBlocks = clampInt(opts.lengthBlocks, 2, 16, 5);
    const doors = clampInt(opts.doors, 1, opts.solo ? 3 : 2, 2);
    const holes = clampInt(opts.holes, 0, 8, 2);
    const roof = opts.roof !== false;
    const reinforced = Boolean(opts.reinforced);

    const width = widthCells * CELL_W;    // interior Y span
    const height = heightCells * CELL_W;  // interior Z span
    const lengthCells = Math.round(lengthBlocks * BLOCK / CELL_W); // total X in cells
    const length = lengthCells * CELL_W;

    const wallColor = normColor(opts.wallColor, [214, 211, 205]);
    const doorColor = normColor(opts.doorColor, [176, 92, 58]); // clearly different (rule)
    const wallMat = opts.wallMaterial || null;
    const doorMat = opts.doorMaterial || null;
    const wallSkin = clampInt(opts.wallSkin, 0, 4, 0);
    const doorSkin = clampInt(opts.doorSkin, 0, 4, 0);
    const wallStyle = { color: wallColor, material: wallMat, skin: wallSkin };
    const doorStyle = { color: doorColor, material: doorMat, skin: doorSkin };

    const halfW = width / 2;
    let props = [];

    // Floor: top face at z=0 -> plate center thin at z=-PLATE_T/2
    props = props.concat(realizeSlab({
        n: 'z', role: 'floor',
        origin: [0, -halfW, -PLATE_T], U: '+x', V: '+y', Uw: length, Vw: width,
    }, tiles, wallStyle));

    // Ceiling: bottom face at z=height (optional)
    if (roof) props = props.concat(realizeSlab({
        n: 'z', role: 'ceiling',
        origin: [0, -halfW, height], U: '+x', V: '+y', Uw: length, Vw: width,
    }, tiles, wallStyle));

    // Shooting holes: placed in the LEFT wall (+Y), 2x2 cells, at eye height,
    // spaced along the length. Returns cell cutouts for the wall grid.
    const eyeRow = clampInt(heightCells * 0.45, 1, heightCells - 2, 4); // ~ eye height
    const holeCutouts = [];
    const holeProps = [];
    if (holes > 0) {
        const span = lengthCells - 4;
        for (let i = 0; i < holes; i++) {
            const c0 = 2 + Math.round((span - 2) * (holes === 1 ? 0.5 : i / (holes - 1)));
            const cut = { c0: Math.min(c0, lengthCells - 2), r0: eyeRow, cw: 2, ch: 2 }; // 2x2 = min
            holeCutouts.push(cut);
            // a small cover panel (the shooting window that opens) marked as a door
            holeProps.push(...realizeSlab({
                n: 'y', role: 'shooting_window',
                origin: [cut.c0 * CELL_W, halfW + PLATE_T, cut.r0 * CELL_W],
                U: '+x', V: '+z', Uw: 2 * CELL_W, Vw: 2 * CELL_W,
            }, tiles, doorStyle));
        }
    }

    // Left wall (+Y): plane at y=+halfW, U=X length, V=Z height, holes cut out
    props = props.concat(realizeSlab({
        n: 'y', role: 'wall',
        origin: [0, halfW, 0], U: '+x', V: '+z', Uw: length, Vw: height,
        holes: holeCutouts,
    }, tiles, wallStyle));
    if (reinforced) props = props.concat(realizeSlab({
        n: 'y', role: 'wall',
        origin: [0, halfW + PLATE_T, 0], U: '+x', V: '+z', Uw: length, Vw: height,
        holes: holeCutouts,
    }, tiles, wallStyle));

    // Right wall (-Y)
    props = props.concat(realizeSlab({
        n: 'y', role: 'wall',
        origin: [0, -halfW - PLATE_T, 0], U: '+x', V: '+z', Uw: length, Vw: height,
    }, tiles, wallStyle));
    if (reinforced) props = props.concat(realizeSlab({
        n: 'y', role: 'wall',
        origin: [0, -halfW - PLATE_T * 2, 0], U: '+x', V: '+z', Uw: length, Vw: height,
    }, tiles, wallStyle));

    props = props.concat(holeProps);

    // Fading-door panels: full cross-section (width x height) across the hall,
    // spaced evenly, leaving the mouth and base-end clear. Marked doorStyle.
    const doorPositions = [];
    for (let i = 0; i < doors; i++) {
        // even spacing between ~1 block in and ~1 block from the end
        const t = doors === 1 ? 0.5 : i / (doors - 1);
        const xCells = Math.round(3 + (lengthCells - 6) * t);
        doorPositions.push(Math.max(2, Math.min(lengthCells - 2, xCells)));
    }
    for (const xc of doorPositions) {
        props = props.concat(realizeSlab({
            n: 'x', role: 'fading_door',
            origin: [xc * CELL_W, -halfW, 0], U: '+y', V: '+z', Uw: width, Vw: height,
        }, tiles, doorStyle));
    }

    // ── rules compliance report ──
    const lengthWalkBlocks = +(length / BLOCK).toFixed(1);
    const doorWidthOK = width >= 48; // >= standard map door width
    const rules = {
        two_player_width: `${width.toFixed(0)}u interior (${(width / PLAYER_W).toFixed(1)} players wide)`,
        entrance_length: `${lengthWalkBlocks} blocks (limit 16)`,
        length_ok: lengthWalkBlocks <= 16,
        fading_doors: `${doors} (limit ${opts.solo ? 3 : 2})`,
        door_width_ok: doorWidthOK,
        shooting_holes: `${holes} (limit 8, min 2x2)`,
        holes_ok: holes <= 8,
        level_ground: true,
        not_blacked_out: colorDist(wallColor, doorColor) > 24, // doors visibly different
    };

    return {
        props,
        dims: { width, height, length, widthCells, heightCells, lengthCells, lengthBlocks: lengthWalkBlocks },
        counts: { total: props.length, doors: doorPositions.length, holes },
        rules,
    };
}

function normColor(c, def) {
    if (!Array.isArray(c) || c.length < 3) return def;
    return c.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v))));
}
function colorDist(a, b) {
    return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

// UMD-ish export (node + browser module)
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { generateEntry, buildPlateSet, SCALE, CELL_W, BLOCK };
}
if (typeof window !== 'undefined') {
    window.BaseEntry = { generateEntry };
}
