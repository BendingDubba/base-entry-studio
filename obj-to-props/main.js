// Electron Main Process - OBJ to GMod Props Converter
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

const OBJParser = require('./obj-parser');
const Voxelizer = require('./voxelizer');
const GreedyMesher = require('./greedy-mesh');
const PropMatcher = require('./prop-matcher');
const ClaudeBuildAgent = require('./claude-agent');
const { gmod, initGmod, setGmodDir } = require('./gmod-materials');

// Use local copy of AD2 encoder (avoids module resolution issues with parent project)
const { encodeAD2, Vector, Angle } = require('./ad2encoder-local');

let mainWindow;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 1000,
        minHeight: 700,
        title: 'OBJ to GMod Props',
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        },
        backgroundColor: '#1a1a2e',
        icon: path.join(__dirname, '..', 'resources', 'advedit.ico')
    });

    mainWindow.loadFile('index.html');
    mainWindow.setMenuBarVisibility(false);
    agent.attachWindow(mainWindow);
}

app.whenReady().then(() => {
    // mount the user's GMod materials (auto-detect or saved override)
    try {
        initGmod(app.getPath('userData'));
    } catch (e) {
        console.warn('[gmod] init failed:', e.message);
    }
    agent.gmod = gmod; // agent lists model-safe materials in its system prompt
    createWindow();
});
app.on('window-all-closed', () => app.quit());

// ── IPC Handlers ────────────────────────────────────────────────────

// Open OBJ file dialog
ipcMain.handle('open-obj', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Import OBJ Model',
        filters: [
            { name: 'Wavefront OBJ', extensions: ['obj'] },
            { name: 'All Files', extensions: ['*'] }
        ],
        properties: ['openFile']
    });

    if (result.canceled || !result.filePaths.length) return null;

    const filePath = result.filePaths[0];
    const objDir = path.dirname(filePath);
    const text = fs.readFileSync(filePath, 'utf-8');
    const parsed = OBJParser.parse(text, objDir);
    const { triangles, colors } = OBJParser.getTrianglesWithColors(parsed);

    return {
        filePath,
        fileName: path.basename(filePath),
        vertexCount: parsed.vertices.length,
        faceCount: parsed.faces.length,
        triangleCount: triangles.length,
        bounds: parsed.bounds,
        vertices: parsed.vertices,
        faces: parsed.faces,
        triangles,
        triangleColors: colors,
        hasMaterials: parsed.materials.size > 0
    };
});

// Smallest PHX block edge - the exact-tiling grid unit
const GRID = 12;
// Keep the voxel grid within ~256 MB of typed arrays
const MAX_VOXELS = 16_000_000;

function snapVoxelSize(v) {
    return Math.max(GRID, Math.round(v / GRID) * GRID);
}

function gridVoxelCount(bounds, voxelSize) {
    let total = 1;
    for (let i = 0; i < 3; i++) {
        total *= Math.ceil((bounds.max[i] - bounds.min[i] + 2 * voxelSize) / voxelSize) + 1;
    }
    return total;
}

// Convert mesh to props.
// The whole pipeline runs in Source coordinates (Z-up): OBJ (x, y, z) with
// Y-up maps to Source (x, -z, y). Doing the conversion up front means the
// prop-orientation angles from the catalog are already in Source space and
// the exported dupe needs no further transformation.
ipcMain.handle('convert-to-props', async (event, data) => {
    const { triangles, triangleColors, scale, voxelSize, fillInterior, maxProps } = data;

    const srcTriangles = triangles.map(tri =>
        tri.map(v => [v[0] * scale, -v[2] * scale, v[1] * scale])
    );

    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const tri of srcTriangles) {
        for (const v of tri) {
            for (let i = 0; i < 3; i++) {
                if (v[i] < min[i]) min[i] = v[i];
                if (v[i] > max[i]) max[i] = v[i];
            }
        }
    }
    const srcBounds = { min, max };

    // Voxel size must sit on the 12-unit PHX grid so greedy blocks can be
    // tiled exactly by props (no gaps, no overlaps)
    let currentVoxelSize = snapVoxelSize(voxelSize);
    while (gridVoxelCount(srcBounds, currentVoxelSize) > MAX_VOXELS) {
        currentVoxelSize += GRID;
    }

    const propLimit = maxProps || 5000;
    let voxelData, filledCount, blocks, meshStats, entities, matchStats;

    for (let attempt = 0; attempt < 8; attempt++) {
        console.log(`Attempt ${attempt + 1}: voxelSize=${currentVoxelSize}, fillInterior=${fillInterior}`);
        voxelData = Voxelizer.voxelize(srcTriangles, triangleColors || null, srcBounds, currentVoxelSize, fillInterior);
        filledCount = Voxelizer.countFilled(voxelData);
        console.log(`  Voxels filled: ${filledCount}, Grid: ${voxelData.dims.join('x')}`);

        const meshResult = GreedyMesher.mesh(voxelData);
        blocks = meshResult.blocks;
        meshStats = meshResult.stats;
        console.log(`  Greedy meshed into ${blocks.length} blocks`);

        const matcher = new PropMatcher();
        const matchResult = matcher.matchAll(blocks, { maxProps: propLimit });
        entities = matchResult.entities;
        matchStats = matchResult.stats;
        console.log(`  Packed into ${entities.length} props (limit: ${propLimit}, truncated: ${matchStats.truncated})`);

        if (!matchStats.truncated) break;

        // Too many props - coarsen the grid and retry
        currentVoxelSize += GRID;
        console.log(`  Exceeds limit of ${propLimit}, retrying with voxelSize=${currentVoxelSize}`);
    }

    return {
        entities,
        voxelData: {
            dims: voxelData.dims,
            origin: voxelData.origin,
            voxelSize: voxelData.voxelSize,
            filledCount
        },
        meshStats,
        matchStats
    };
});

// Auto-output directory for AD2 files
const AD2_OUTPUT_DIR = 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\GarrysMod\\garrysmod\\data\\advdupe2\\obj2adv';

// Export as AD2. Entities are already in real Source coordinates.
ipcMain.handle('export-ad2', async (event, data) => {
    const { entities, name, weld, zOffset } = data;
    if (!entities || entities.length === 0) {
        throw new Error('Nothing to export');
    }

    fs.mkdirSync(AD2_OUTPUT_DIR, { recursive: true });

    const fileName = (name || 'obj_recreation').replace(/[<>:"/\\|?*]/g, '_') + '.txt';
    const filePath = path.join(AD2_OUTPUT_DIR, fileName);

    const ad2Entities = {};
    const ad2Constraints = {};
    let constraintIndex = 1;

    // Bottom of the dupe (visual boxes), for the HeadEnt ground offset
    let minZ = Infinity;
    for (const ent of entities) {
        const centerZ = ent.vz !== undefined ? ent.vz : ent.z;
        const bottom = centerZ - (ent.worldSz || 0) / 2;
        if (bottom < minZ) minZ = bottom;
    }

    for (let i = 0; i < entities.length; i++) {
        const ent = entities[i];
        const color = ent.color || [200, 200, 200];
        const alpha = Number.isFinite(ent.alpha) ? ent.alpha : 255;
        const pos = Vector(ent.x, ent.y, ent.z);
        const ang = Angle(ent.pitch || 0, ent.yaw || 0, ent.roll || 0);

        const entMods = {
            colour: {
                Color: {
                    r: color[0],
                    g: color[1],
                    b: color[2],
                    a: alpha
                },
                // RENDERMODE_TRANSALPHA so transparency actually renders in game
                RenderMode: alpha < 255 ? 4 : 0,
                RenderFX: 0
            }
        };
        // apply a GMod material override (only real, model-safe materials)
        if (ent.material && gmod.has(ent.material)) {
            entMods.material = { MaterialOverride: ent.material };
        }

        ad2Entities[String(i + 1)] = {
            Class: 'prop_physics',
            Model: ent.model,
            Skin: 0,
            CollisionGroup: 0,
            Pos: pos,
            Angle: ang,
            Frozen: true,
            ColorR: color[0],
            ColorG: color[1],
            ColorB: color[2],
            ColorA: alpha,
            EntityMods: entMods,
            PhysicsObjects: {
                0: {
                    Pos: pos,
                    Angle: ang,
                    Frozen: true
                }
            }
        };

        if (weld && i > 0) {
            ad2Constraints[String(constraintIndex)] = {
                Type: 'Weld',
                Ent1: i,
                Ent2: i + 1,
                Bone1: 0,
                Bone2: 0,
                forcelimit: 0
            };
            constraintIndex++;
        }
    }

    const head = entities[0];
    // AdvDupe2 pastes at trace.HitPos.z + HeadEnt.Z (+ the player's own
    // advdupe2_offset_z). Z = head-above-bottom grounds the build exactly;
    // the configurable paste offset (default -160) shifts it from there.
    const pasteOffset = Number.isFinite(zOffset) ? zOffset : -160;
    const dupeData = {
        Entities: ad2Entities,
        Constraints: ad2Constraints,
        HeadEnt: {
            Index: 1,
            Pos: Vector(head.x, head.y, head.z),
            Z: head.z - (Number.isFinite(minZ) ? minZ : head.z) + pasteOffset
        }
    };

    const ad2Buffer = encodeAD2(dupeData, {
        name: name || 'OBJ Recreation',
        description: `Recreated with ${entities.length} props`
    });

    fs.writeFileSync(filePath, ad2Buffer);
    console.log(`Exported AD2 to: ${filePath}`);

    return { filePath, size: ad2Buffer.length };
});

// ── Claude build agent ──────────────────────────────────────────────

// Round-trip to the renderer: it renders the current build from a view
// preset and replies with a PNG data URL (used by Claude's render_view tool)
const pendingRenders = new Map();
let renderSeq = 0;

function requestRender(view) {
    return new Promise((resolve, reject) => {
        if (!mainWindow || mainWindow.isDestroyed()) {
            reject(new Error('No window to render in.'));
            return;
        }
        const id = ++renderSeq;
        pendingRenders.set(id, { resolve, reject });
        mainWindow.webContents.send('render-request', { id, view });
        setTimeout(() => {
            if (pendingRenders.delete(id)) reject(new Error('Render timed out.'));
        }, 15000);
    });
}

ipcMain.on('render-response', (event, { id, dataUrl, error }) => {
    const pending = pendingRenders.get(id);
    if (!pending) return;
    pendingRenders.delete(id);
    if (error) pending.reject(new Error(error));
    else pending.resolve(dataUrl);
});

const agent = new ClaudeBuildAgent(() => app.getPath('userData'), requestRender);

// Turn boxes (min-corner + size, Source units) into prop entities.
// Packed per box so each box's material + transparency ride onto its props.
function boxesToEntities(boxes, maxProps) {
    const limit = maxProps || 5000;
    const matcher = new PropMatcher();
    const entities = [];
    let truncated = false;

    for (const b of boxes) {
        if (entities.length >= limit) { truncated = true; break; }

        const x0 = Math.round(b.x / GRID) * GRID;
        const y0 = Math.round(b.y / GRID) * GRID;
        const z0 = Math.round(b.z / GRID) * GRID;
        const sx = Math.max(GRID, Math.round(b.sx / GRID) * GRID);
        const sy = Math.max(GRID, Math.round(b.sy / GRID) * GRID);
        const sz = Math.max(GRID, Math.round(b.sz / GRID) * GRID);

        const block = {
            x: x0 + sx / 2,
            y: y0 + sy / 2,
            z: z0 + sz / 2,
            sx, sy, sz,
            color: Array.isArray(b.color) && b.color.length >= 3
                ? b.color.slice(0, 3).map(c => Math.max(0, Math.min(255, Math.round(c))))
                : [200, 200, 200]
        };

        const { entities: packed, stats } = matcher.matchAll([block], { maxProps: limit - entities.length });
        if (stats.truncated) truncated = true;

        // material only survives the export if it's a real model-safe material
        const material = b.material && gmod.has(b.material) ? b.material : null;
        const alpha = Number.isFinite(b.alpha)
            ? Math.max(0, Math.min(255, Math.round(b.alpha * 255)))
            : 255;
        for (const e of packed) {
            e.material = material;
            e.alpha = alpha;
            entities.push(e);
        }
    }

    return {
        entities,
        stats: {
            totalProps: entities.length,
            inputBlocks: boxes.length,
            truncated,
            propTypes: new Set(entities.map(e => e.model)).size
        }
    };
}

ipcMain.handle('ai-get-config', async () => agent.getConfig());
ipcMain.handle('ai-set-config', async (event, config) => agent.setConfig(config));

// ── GMod materials ───────────────────────────────────────────────────
ipcMain.handle('gmod-status', async () => gmod.status());
ipcMain.handle('gmod-materials', async () => ({ materials: gmod.materials }));
ipcMain.handle('gmod-set-dir', async (event, { dir }) => {
    const status = setGmodDir(app.getPath('userData'), dir || null);
    agent.gmod = gmod;
    return status;
});
ipcMain.handle('gmod-texture', async (event, { name }) => {
    const t = gmod.texture(name);
    if (!t) return null;
    // RGBA is big; base64 it once here and rebuild the ImageData in the renderer
    return {
        width: t.width,
        height: t.height,
        hasAlpha: t.hasAlpha,
        rgba: Buffer.from(t.rgba).toString('base64')
    };
});

ipcMain.handle('agent-start', async (event, { prompt, model }) => {
    agent.start(prompt, model); // validates key, then runs async; progress via 'agent-event'
    return { started: true };
});

ipcMain.handle('agent-message', async (event, { text }) => {
    agent.send(text);
    return { started: true };
});

ipcMain.handle('agent-stop', async () => {
    agent.stop();
    return { stopping: true };
});

ipcMain.handle('agent-state', async () => agent.getState());

// Pack a box list into PHX prop entities (CAD view + export)
ipcMain.handle('pack-boxes', async (event, { boxes, maxProps }) => {
    return boxesToEntities(boxes || agent.getBoxes(), maxProps);
});
