// VibeDupe renderer - live Claude build session + 3D visualizer
// Left panel streams Claude's thinking/text/tool activity; the viewport
// updates live as Claude places boxes. LIVE shows the box model, CAD shows
// the packed PHX props that get exported to AdvDupe2.

const { ipcRenderer } = require('electron');
const THREE = require('three');
const path = require('path');

// ── State ───────────────────────────────────────────────────────────
let mode = null;            // 'ai' | 'obj'
let viewMode = 'live';      // 'live' | 'cad'
let boxes = [];             // Claude's boxes (Source coords, min corner + size)
let buildName = null;
let objData = null;         // imported OBJ (renderer-side parse or via main)
let propEntities = null;    // packed props (CAD view + export)
let cadDirty = true;
let busy = false;
let hasSession = false;
let userMovedCamera = false;
let framedOnce = false;

// Three.js
let renderer, scene, camera;
let boxesGroup, propsGroup, originalGroup;
let gridHelper;
let offRenderer = null, offCamera = null;
let lastRenderThumb = null; // last render_view capture, for the chat entry

let spherical = { theta: Math.PI / 4, phi: Math.PI / 3, radius: 900 };
let orbitTarget = new THREE.Vector3(0, 80, 0);
let isOrbiting = false, isPanning = false;
let lastMouse = { x: 0, y: 0 };

const $ = (id) => document.getElementById(id);

// ── GMod material textures (async, cached) ──────────────────────────
// name -> { tex, hasAlpha } | 'loading' | null(failed)
const gmodTexCache = new Map();

async function loadGmodTexture(name) {
    if (gmodTexCache.has(name)) return; // loading, done, or known-failed
    gmodTexCache.set(name, 'loading');
    try {
        const t = await ipcRenderer.invoke('gmod-texture', { name });
        if (!t) { gmodTexCache.set(name, null); return; }
        const bin = atob(t.rgba);
        const rgba = new Uint8ClampedArray(bin.length);
        for (let i = 0; i < bin.length; i++) rgba[i] = bin.charCodeAt(i);
        const canvas = document.createElement('canvas');
        canvas.width = t.width;
        canvas.height = t.height;
        canvas.getContext('2d').putImageData(new ImageData(rgba, t.width, t.height), 0, 0);
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = 8;
        gmodTexCache.set(name, { tex, hasAlpha: t.hasAlpha });
        refreshPreviewTextures(); // the texture arrived — repaint the current view
    } catch {
        gmodTexCache.set(name, null);
    }
}

// Apply a GMod material texture + transparency to a preview material.
// alpha01 is 0..1. Keeps the base color so it tints the texture like game does.
function applyGmodSurface(mat, materialName, alpha01) {
    const a = Number.isFinite(alpha01) ? alpha01 : 1;
    if (a < 1) { mat.transparent = true; mat.opacity = a; mat.depthWrite = false; }
    if (!materialName) return;
    const c = gmodTexCache.get(materialName);
    if (c && c.tex) {
        mat.map = c.tex;
        if (c.hasAlpha) mat.transparent = true;
        mat.needsUpdate = true;
    } else if (c === undefined) {
        loadGmodTexture(materialName);
    }
}

// Rebuild the active preview so freshly-loaded textures show up.
function refreshPreviewTextures() {
    rebuildBoxes();
    if (propEntities) rebuildProps(propEntities);
}

// ── Coordinate mapping ──────────────────────────────────────────────
// Source (x, y, z; Z up, Y left) -> three (x, z, -y; Y up)
function srcToThree(x, y, z) {
    return new THREE.Vector3(x, z, -y);
}

// ── Init three ──────────────────────────────────────────────────────
function init() {
    const container = $('viewport');

    renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setClearColor(0xf2f0ec);
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.insertBefore(renderer.domElement, container.firstChild);

    scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0xf2f0ec, 6000, 16000);

    camera = new THREE.PerspectiveCamera(55, container.clientWidth / container.clientHeight, 0.5, 100000);
    updateCamera();

    const hemi = new THREE.HemisphereLight(0xffffff, 0xcdc9c1, 1.05);
    scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 0.9);
    dir.position.set(350, 600, 250);
    scene.add(dir);
    const dir2 = new THREE.DirectionalLight(0xffffff, 0.25);
    dir2.position.set(-300, 200, -350);
    scene.add(dir2);

    gridHelper = new THREE.GridHelper(6144, 128, 0xc9c5be, 0xdedad3);
    scene.add(gridHelper);

    boxesGroup = new THREE.Group();
    propsGroup = new THREE.Group();
    originalGroup = new THREE.Group();
    propsGroup.visible = false;
    originalGroup.visible = false;
    scene.add(boxesGroup, propsGroup, originalGroup);

    // offscreen renderer for Claude's render_view tool
    offRenderer = new THREE.WebGLRenderer({ antialias: true, canvas: document.createElement('canvas') });
    offRenderer.setClearColor(0xf2f0ec);
    offRenderer.setSize(768, 576);
    offCamera = new THREE.PerspectiveCamera(50, 768 / 576, 0.5, 100000);

    setupInput(container);
    animate();
}

function animate() {
    requestAnimationFrame(animate);
    renderer.render(scene, camera);
}

function updateCamera() {
    const x = orbitTarget.x + spherical.radius * Math.sin(spherical.phi) * Math.cos(spherical.theta);
    const y = orbitTarget.y + spherical.radius * Math.cos(spherical.phi);
    const z = orbitTarget.z + spherical.radius * Math.sin(spherical.phi) * Math.sin(spherical.theta);
    camera.position.set(x, y, z);
    camera.lookAt(orbitTarget);
}

function setupInput(container) {
    container.addEventListener('mousedown', (e) => {
        if (e.target !== renderer.domElement) return;
        if (e.button === 0) isOrbiting = true;
        if (e.button === 2 || e.button === 1) isPanning = true;
        lastMouse = { x: e.clientX, y: e.clientY };
    });
    window.addEventListener('mouseup', () => { isOrbiting = false; isPanning = false; });
    window.addEventListener('mousemove', (e) => {
        const dx = e.clientX - lastMouse.x;
        const dy = e.clientY - lastMouse.y;
        lastMouse = { x: e.clientX, y: e.clientY };
        if (isOrbiting) {
            userMovedCamera = true;
            spherical.theta += dx * 0.005;
            spherical.phi = Math.max(0.08, Math.min(Math.PI - 0.08, spherical.phi - dy * 0.005));
            updateCamera();
        }
        if (isPanning) {
            userMovedCamera = true;
            const panSpeed = spherical.radius * 0.0012;
            const fwd = camera.getWorldDirection(new THREE.Vector3());
            const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
            orbitTarget.addScaledVector(right, -dx * panSpeed);
            orbitTarget.y += dy * panSpeed;
            updateCamera();
        }
    });
    container.addEventListener('wheel', (e) => {
        if (e.target !== renderer.domElement) return;
        e.preventDefault();
        userMovedCamera = true;
        spherical.radius *= e.deltaY > 0 ? 1.1 : 0.9;
        spherical.radius = Math.max(30, Math.min(60000, spherical.radius));
        updateCamera();
    }, { passive: false });
    container.addEventListener('contextmenu', (e) => e.preventDefault());

    window.addEventListener('resize', () => {
        const w = container.clientWidth, h = container.clientHeight;
        renderer.setSize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    });

    // drag & drop OBJ
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', async (e) => {
        e.preventDefault();
        const file = e.dataTransfer.files[0];
        if (file && /\.obj$/i.test(file.name)) {
            const text = await file.text();
            const objDir = file.path ? path.dirname(file.path) : null;
            const OBJParser = require('./obj-parser');
            const parsed = OBJParser.parse(text, objDir);
            const { triangles, colors } = OBJParser.getTrianglesWithColors(parsed);
            await loadOBJ({
                fileName: file.name,
                bounds: parsed.bounds,
                triangles,
                triangleColors: colors,
                triangleCount: triangles.length
            });
        }
    });
}

// ── Scene builders ──────────────────────────────────────────────────
function disposeGroup(group) {
    while (group.children.length > 0) {
        const child = group.children[0];
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
        group.remove(child);
    }
}

function rebuildBoxes() {
    disposeGroup(boxesGroup);
    for (const b of boxes) {
        const center = srcToThree(b.x + b.sx / 2, b.y + b.sy / 2, b.z + b.sz / 2);
        const geometry = new THREE.BoxGeometry(b.sx, b.sz, b.sy); // src (sx,sy,sz) -> three (sx,sz,sy)
        const c = b.color || [200, 200, 200];
        const material = new THREE.MeshStandardMaterial({
            color: (c[0] << 16) | (c[1] << 8) | c[2],
            roughness: 0.85,
            metalness: 0.02
        });
        applyGmodSurface(material, b.material, b.alpha);
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.copy(center);
        boxesGroup.add(mesh);

        const edges = new THREE.LineSegments(
            new THREE.EdgesGeometry(geometry),
            new THREE.LineBasicMaterial({ color: 0x141414, transparent: true, opacity: 0.18 })
        );
        edges.position.copy(center);
        boxesGroup.add(edges);
    }
}

function rebuildProps(entities) {
    disposeGroup(propsGroup);
    for (const ent of entities) {
        // draw the visual box (vx,vy,vz), not the entity origin - some PHX
        // models have off-center origins
        const pos = srcToThree(
            ent.vx !== undefined ? ent.vx : ent.x,
            ent.vy !== undefined ? ent.vy : ent.y,
            ent.vz !== undefined ? ent.vz : ent.z
        );
        const geometry = new THREE.BoxGeometry(ent.worldSx || 24, ent.worldSz || 24, ent.worldSy || 24);
        const c = ent.color || [200, 200, 200];
        const material = new THREE.MeshStandardMaterial({
            color: (c[0] << 16) | (c[1] << 8) | c[2],
            roughness: 0.85,
            metalness: 0.02
        });
        // entity alpha is 0-255 here; material overrides ride on the entity too
        applyGmodSurface(material, ent.material, (Number.isFinite(ent.alpha) ? ent.alpha : 255) / 255);
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.copy(pos);
        propsGroup.add(mesh);

        const edges = new THREE.LineSegments(
            new THREE.EdgesGeometry(geometry),
            new THREE.LineBasicMaterial({ color: 0x141414, transparent: true, opacity: 0.3 })
        );
        edges.position.copy(pos);
        propsGroup.add(edges);
    }
}

function rebuildOriginal() {
    disposeGroup(originalGroup);
    if (!objData) return;
    const scale = parseFloat($('p-scale').value) || 48;

    const positions = [], normals = [], vertColors = [];
    const hasColors = objData.triangleColors && objData.triangleColors.length > 0;
    for (let ti = 0; ti < objData.triangles.length; ti++) {
        const tri = objData.triangles[ti];
        const [v0, v1, v2] = tri;
        const ax = v1[0] - v0[0], ay = v1[1] - v0[1], az = v1[2] - v0[2];
        const bx = v2[0] - v0[0], by = v2[1] - v0[1], bz = v2[2] - v0[2];
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        const col = hasColors ? objData.triangleColors[ti] : [150, 160, 180];
        for (const v of tri) {
            // OBJ Y-up coords map to three identically after the src round-trip
            positions.push(v[0] * scale, v[1] * scale, v[2] * scale);
            normals.push(nx / len, ny / len, nz / len);
            vertColors.push(col[0] / 255, col[1] / 255, col[2] / 255);
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(vertColors, 3));
    const material = new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.8, metalness: 0.02, side: THREE.DoubleSide
    });
    originalGroup.add(new THREE.Mesh(geometry, material));
}

// ── Bounds / camera framing ─────────────────────────────────────────
function contentBounds() {
    const min = new THREE.Vector3(Infinity, Infinity, Infinity);
    const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    const grow = (v) => { min.min(v); max.max(v); };

    if (mode === 'ai' && boxes.length > 0) {
        for (const b of boxes) {
            grow(srcToThree(b.x, b.y, b.z));
            grow(srcToThree(b.x + b.sx, b.y + b.sy, b.z + b.sz));
        }
    } else if (propEntities && propEntities.length > 0) {
        for (const e of propEntities) {
            const p = srcToThree(
                e.vx !== undefined ? e.vx : e.x,
                e.vy !== undefined ? e.vy : e.y,
                e.vz !== undefined ? e.vz : e.z
            );
            const half = new THREE.Vector3((e.worldSx || 24) / 2, (e.worldSz || 24) / 2, (e.worldSy || 24) / 2);
            grow(p.clone().sub(half));
            grow(p.clone().add(half));
        }
    } else if (objData) {
        const s = parseFloat($('p-scale').value) || 48;
        grow(new THREE.Vector3(objData.bounds.min[0] * s, objData.bounds.min[1] * s, objData.bounds.min[2] * s));
        grow(new THREE.Vector3(objData.bounds.max[0] * s, objData.bounds.max[1] * s, objData.bounds.max[2] * s));
    } else {
        return null;
    }
    const center = min.clone().add(max).multiplyScalar(0.5);
    const size = Math.max(max.x - min.x, max.y - min.y, max.z - min.z, 48);
    return { center, size };
}

function frameContent(force) {
    const b = contentBounds();
    if (!b) return;
    if (!force && userMovedCamera && framedOnce) return;
    orbitTarget.copy(b.center);
    spherical.radius = Math.max(150, b.size * 1.7);
    framedOnce = true;
    updateCamera();
}

// view direction presets in SOURCE coords (looking AT the build)
const VIEW_DIRS = {
    front: [1, 0, 0.35],
    back: [-1, 0, 0.35],
    left: [0, 1, 0.35],
    right: [0, -1, 0.35],
    top: [0.02, 0, 1],
    iso_front_left: [1, 1, 0.7],
    iso_front_right: [1, -1, 0.7],
    iso_back_left: [-1, 1, 0.7],
    iso_back_right: [-1, -1, 0.7]
};

function setViewPreset(view) {
    const d = VIEW_DIRS[view] || VIEW_DIRS.iso_front_right;
    const b = contentBounds();
    if (b) {
        orbitTarget.copy(b.center);
        spherical.radius = Math.max(150, b.size * 1.8);
    }
    const dir = srcToThree(d[0], d[1], d[2]).normalize();
    spherical.phi = Math.acos(Math.max(-1, Math.min(1, dir.y)));
    spherical.theta = Math.atan2(dir.z, dir.x);
    updateCamera();
}

// ── Offscreen render for Claude's render_view tool ──────────────────
ipcRenderer.on('render-request', (event, { id, view }) => {
    try {
        const dataUrl = renderOffscreen(view);
        lastRenderThumb = dataUrl;
        ipcRenderer.send('render-response', { id, dataUrl });
    } catch (err) {
        ipcRenderer.send('render-response', { id, error: String(err.message || err) });
    }
});

function renderOffscreen(view) {
    const b = contentBounds();
    if (!b) throw new Error('Nothing to render.');

    const d = VIEW_DIRS[view] || VIEW_DIRS.iso_front_right;
    const dir = srcToThree(d[0], d[1], d[2]).normalize();
    offCamera.position.copy(b.center).addScaledVector(dir, b.size * 1.9);
    offCamera.lookAt(b.center);

    // always render Claude's boxes, whatever the user is looking at
    const vis = [boxesGroup.visible, propsGroup.visible, originalGroup.visible];
    boxesGroup.visible = true;
    propsGroup.visible = false;
    originalGroup.visible = false;
    offRenderer.render(scene, offCamera);
    [boxesGroup.visible, propsGroup.visible, originalGroup.visible] = vis;

    return offRenderer.domElement.toDataURL('image/png');
}

// ── Chat panel ──────────────────────────────────────────────────────
const chatPane = () => $('pane-chat');
let currentEntry = null;   // { kind: 'thinking'|'text', bodyEl }
const toolEntries = new Map();

function chatScroll() {
    const p = chatPane();
    p.scrollTop = p.scrollHeight;
}

function addEntry(html, className) {
    const div = document.createElement('div');
    div.className = `entry ${className}`;
    div.innerHTML = html;
    chatPane().appendChild(div);
    chatScroll();
    return div;
}

function addUserEntry(text) {
    currentEntry = null;
    const div = addEntry('<div class="who">YOU</div><div class="body"></div>', 'user');
    div.querySelector('.body').textContent = text;
}

function addInfoEntry(text) {
    currentEntry = null;
    const div = addEntry('<div class="who">VIBEDUPE</div><div class="body"></div>', 'info');
    div.querySelector('.body').textContent = text;
}

function addErrorEntry(text) {
    currentEntry = null;
    const div = addEntry('<div class="who">ERROR</div><div class="body"></div>', 'error');
    div.querySelector('.body').textContent = text;
}

function startBlock(kind) {
    if (kind === 'thinking') {
        const div = addEntry('<div class="thead">THINKING</div><div class="body"></div>', 'thinking');
        const head = div.querySelector('.thead');
        head.addEventListener('click', () => div.classList.toggle('collapsed'));
        currentEntry = { kind, el: div, bodyEl: div.querySelector('.body') };
    } else {
        const div = addEntry('<div class="who">CLAUDE</div><div class="body"></div>', 'claude');
        currentEntry = { kind, el: div, bodyEl: div.querySelector('.body') };
    }
}

function appendDelta(kind, text) {
    if (!currentEntry || currentEntry.kind !== kind) startBlock(kind);
    currentEntry.bodyEl.textContent += text;
    chatScroll();
}

// collapse a finished thinking block once Claude moves on
function collapseThinking() {
    if (currentEntry && currentEntry.kind === 'thinking') {
        currentEntry.el.classList.add('collapsed');
    }
}

const TOOL_LABELS = {
    add_boxes: 'Add boxes',
    update_boxes: 'Update boxes',
    remove_boxes: 'Remove boxes',
    clear_build: 'Clear build',
    set_build_name: 'Name build',
    render_view: 'Render view'
};

function upsertToolEntry(ev) {
    let el = toolEntries.get(ev.id);
    if (!el) {
        currentEntry = null;
        el = addEntry('', 'tool');
        toolEntries.set(ev.id, el);
    }
    const label = TOOL_LABELS[ev.name] || ev.name;
    const detail = ev.input ? ` <span style="color:var(--ink-faint)">${escapeHtml(String(ev.input))}</span>` : '';
    el.innerHTML = `<span class="tname">${label}</span>${detail} <span class="tstate ${ev.state}">&middot; ${ev.state}</span>`;
    if (ev.name === 'render_view' && ev.state === 'done' && lastRenderThumb) {
        const img = document.createElement('img');
        img.src = lastRenderThumb;
        el.appendChild(img);
    }
    if (ev.state === 'error' && ev.detail) {
        const s = document.createElement('span');
        s.style.color = 'var(--bad)';
        s.textContent = ` ${ev.detail}`;
        el.appendChild(s);
    }
    chatScroll();
}

function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── Toasts ──────────────────────────────────────────────────────────
function toast(text) {
    const wrap = $('toasts');
    const div = document.createElement('div');
    div.className = 'toast';
    div.textContent = text;
    wrap.appendChild(div);
    while (wrap.children.length > 3) wrap.removeChild(wrap.firstChild);
    setTimeout(() => div.remove(), 3200);
}

// ── MODEL tab ───────────────────────────────────────────────────────
function updateModelPane() {
    $('m-name').textContent = buildName || (objData ? objData.fileName : '-');
    $('m-boxes').textContent = mode === 'ai' ? boxes.length : '-';

    if (mode === 'ai' && boxes.length > 0) {
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        for (const b of boxes) {
            min[0] = Math.min(min[0], b.x); max[0] = Math.max(max[0], b.x + b.sx);
            min[1] = Math.min(min[1], b.y); max[1] = Math.max(max[1], b.y + b.sy);
            min[2] = Math.min(min[2], b.z); max[2] = Math.max(max[2], b.z + b.sz);
        }
        $('m-extents').textContent = `${max[0] - min[0]} x ${max[1] - min[1]} x ${max[2] - min[2]}`;
    } else {
        $('m-extents').textContent = '-';
    }

    if (propEntities) {
        $('m-props').textContent = propEntities.length.toLocaleString();
        $('m-types').textContent = String(new Set(propEntities.map(e => e.model)).size);
    }
}

// ── View mode (LIVE / CAD) ──────────────────────────────────────────
async function setViewMode(vm) {
    viewMode = vm;
    $('mode-live').classList.toggle('active', vm === 'live');
    $('mode-cad').classList.toggle('active', vm === 'cad');

    if (vm === 'cad') {
        await ensurePacked();
        boxesGroup.visible = false;
        originalGroup.visible = false;
        propsGroup.visible = true;
    } else {
        propsGroup.visible = false;
        boxesGroup.visible = mode === 'ai';
        originalGroup.visible = mode === 'obj';
    }
}

async function ensurePacked() {
    if (mode === 'ai') {
        if (!cadDirty && propEntities) return;
        if (boxes.length === 0) { propEntities = []; rebuildProps([]); return; }
        const maxProps = parseInt($('p-maxprops').value) || 5000;
        const { entities, stats } = await ipcRenderer.invoke('pack-boxes', { boxes, maxProps });
        propEntities = entities;
        cadDirty = false;
        rebuildProps(entities);
        $('m-trunc').textContent = stats.truncated ? 'yes' : 'no';
        updateModelPane();
    }
    // obj mode: propEntities already set by the convert flow
}

// ── Agent events ────────────────────────────────────────────────────
ipcRenderer.on('agent-event', async (event, ev) => {
    switch (ev.type) {
        case 'status':
            busy = ev.busy;
            document.body.classList.toggle('busy', busy);
            $('claude-status').style.visibility = busy ? 'visible' : 'hidden';
            $('btn-riff').disabled = busy;
            break;
        case 'block_start':
            if (ev.block === 'text') collapseThinking();
            startBlock(ev.block);
            break;
        case 'thinking_delta':
            appendDelta('thinking', ev.text);
            break;
        case 'text_delta':
            appendDelta('text', ev.text);
            break;
        case 'tool':
            collapseThinking();
            upsertToolEntry(ev);
            break;
        case 'boxes':
            boxes = ev.boxes || [];
            if (ev.name) buildName = ev.name;
            cadDirty = true;
            rebuildBoxes();
            updateModelPane();
            $('btn-export').disabled = boxes.length === 0 && !propEntities;
            if (viewMode === 'live') frameContent(false);
            break;
        case 'name':
            buildName = ev.name;
            $('build-title').textContent = ev.name;
            updateModelPane();
            break;
        case 'toast':
            toast(ev.text);
            break;
        case 'error':
            addErrorEntry(ev.message);
            break;
        case 'stopped':
            addInfoEntry('Stopped.');
            break;
        case 'done':
            toast(`Claude finished - ${ev.boxCount} boxes`);
            if (viewMode === 'cad') { cadDirty = true; await ensurePacked(); }
            break;
    }
});

// ── Session control ─────────────────────────────────────────────────
async function startSession(prompt) {
    const model = $('p-model').value || undefined;
    await saveConfig();

    enterEditor('ai');
    boxes = [];
    buildName = null;
    propEntities = null;
    cadDirty = true;
    framedOnce = false;
    userMovedCamera = false;
    chatPane().innerHTML = '';
    toolEntries.clear();
    rebuildBoxes();
    rebuildProps([]);
    $('build-title').textContent = 'Untitled build';
    setViewMode('live');

    addUserEntry(prompt);
    try {
        await ipcRenderer.invoke('agent-start', { prompt, model });
        hasSession = true;
    } catch (err) {
        addErrorEntry(cleanIpcError(err));
    }
}

async function sendFollowUp(text) {
    if (busy) { toast('Claude is working - stop it first'); return; }
    addUserEntry(text);
    try {
        if (hasSession) {
            await ipcRenderer.invoke('agent-message', { text });
        } else {
            await ipcRenderer.invoke('agent-start', { prompt: text, model: $('p-model').value || undefined });
            hasSession = true;
            if (mode !== 'ai') { mode = 'ai'; setViewMode('live'); }
        }
    } catch (err) {
        addErrorEntry(cleanIpcError(err));
    }
}

function cleanIpcError(err) {
    return String(err.message || err).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

// ── OBJ import ──────────────────────────────────────────────────────
async function importOBJDialog() {
    const data = await ipcRenderer.invoke('open-obj');
    if (data) await loadOBJ(data);
}

async function loadOBJ(data) {
    enterEditor('obj');
    objData = data;
    buildName = data.fileName.replace(/\.obj$/i, '');
    $('build-title').textContent = data.fileName;
    rebuildOriginal();
    setViewMode('live');
    frameContent(true);
    addInfoEntry(`Imported ${data.fileName} (${data.triangleCount.toLocaleString()} triangles). Converting to props...`);
    toast('Converting to props...');

    try {
        const scale = parseFloat($('p-scale').value) || 48;
        const voxelSize = parseInt($('p-voxel').value) || 12;
        const fillInterior = $('p-fill').checked;
        const maxProps = parseInt($('p-maxprops').value) || 5000;

        const result = await ipcRenderer.invoke('convert-to-props', {
            triangles: data.triangles,
            triangleColors: data.triangleColors,
            scale, voxelSize, fillInterior, maxProps
        });
        propEntities = result.entities;
        cadDirty = false;
        rebuildProps(propEntities);
        updateModelPane();
        $('m-props').textContent = result.matchStats.totalProps.toLocaleString();
        $('m-types').textContent = String(result.matchStats.propTypes);
        $('m-trunc').textContent = result.matchStats.truncated ? 'yes' : 'no';
        $('btn-export').disabled = false;
        addInfoEntry(`Converted to ${result.matchStats.totalProps.toLocaleString()} props. Switch to CAD to see them; Export AD2 when happy.`);
        toast(`${result.matchStats.totalProps.toLocaleString()} props`);
        await setViewMode('cad');
        frameContent(true);
    } catch (err) {
        addErrorEntry('Conversion failed: ' + cleanIpcError(err));
    }
}

// ── Export ──────────────────────────────────────────────────────────
async function exportAD2() {
    try {
        if (mode === 'ai') await ensurePacked();
        if (!propEntities || propEntities.length === 0) {
            toast('Nothing to export yet');
            return;
        }
        const weld = $('p-weld').checked;
        const zOffset = parseFloat($('p-zoffset').value);
        const name = buildName || 'vibedupe_build';
        const result = await ipcRenderer.invoke('export-ad2', {
            entities: propEntities, name, weld,
            zOffset: Number.isFinite(zOffset) ? zOffset : -160
        });
        toast(`Exported ${propEntities.length.toLocaleString()} props`);
        addInfoEntry(`Exported to ${result.filePath} (${(result.size / 1024).toFixed(1)} KB). In game: Advanced Duplicator 2 > obj2adv.`);
    } catch (err) {
        addErrorEntry('Export failed: ' + cleanIpcError(err));
    }
}

// ── Config (PARAMS) ─────────────────────────────────────────────────
async function initConfig() {
    const cfg = await ipcRenderer.invoke('ai-get-config');
    const sel = $('p-model');
    sel.innerHTML = '';
    for (const m of cfg.models) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m;
        if (m === cfg.model) opt.selected = true;
        sel.appendChild(opt);
    }
    if (cfg.keySource === 'saved') $('p-key').placeholder = 'API key saved (paste to replace)';
    else if (cfg.keySource === 'env') $('p-key').placeholder = 'Using ANTHROPIC_API_KEY from env';
    return cfg;
}

async function saveConfig() {
    const key = $('p-key').value.trim();
    const model = $('p-model').value;
    const cfg = await ipcRenderer.invoke('ai-set-config', { apiKey: key || undefined, model });
    if (key) {
        $('p-key').value = '';
        $('p-key').placeholder = 'API key saved (paste to replace)';
    }
    return cfg;
}

// ── GMod materials status ───────────────────────────────────────────
function renderGmodStatus(s) {
    const el = $('gmod-status');
    if (!s || !s.mounted) {
        el.innerHTML = `<span style="color:#c94f38">Not mounted</span> — ${s && s.error ? s.error : 'no Garry\'s Mod install found'}`;
    } else {
        el.innerHTML = `<span style="color:#1fa860">Mounted ✓</span> ${s.materials} materials (${s.source})<br><span style="opacity:.7">${s.dir}</span>`;
    }
}

async function initGmodStatus() {
    try {
        renderGmodStatus(await ipcRenderer.invoke('gmod-status'));
    } catch { /* main not ready */ }
}

$('btn-gmod-apply').addEventListener('click', async () => {
    const dir = $('gmod-dir').value.trim();
    $('gmod-status').textContent = 'Scanning…';
    try {
        const s = await ipcRenderer.invoke('gmod-set-dir', { dir: dir || null });
        renderGmodStatus(s);
        gmodTexCache.clear(); // re-decode against the new mount
        refreshPreviewTextures();
        toast(s.mounted ? `GMod: ${s.materials} materials` : 'GMod not mounted');
    } catch (err) {
        $('gmod-status').textContent = 'Failed: ' + cleanIpcError(err);
    }
});

// ── UI wiring ───────────────────────────────────────────────────────
function enterEditor(newMode) {
    mode = newMode;
    document.body.classList.add('editor');
}

// landing
$('btn-riff').addEventListener('click', riff);
$('hero-prompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); riff(); }
});

let landingKeyRow = null;
async function riff() {
    const prompt = $('hero-prompt').value.trim();
    const errEl = $('landing-error');
    errEl.textContent = '';
    if (!prompt) { errEl.textContent = 'Describe the build first.'; return; }

    const cfg = await initConfig();
    if (!cfg.hasApiKey && !landingKeyRow) {
        // first run: ask for the key right here instead of hiding it in PARAMS
        landingKeyRow = document.createElement('div');
        landingKeyRow.style.cssText = 'display:flex; gap:8px; margin-top:12px; width:min(680px,100%);';
        landingKeyRow.innerHTML = `
            <input type="password" id="landing-key" placeholder="Paste your Anthropic API key (sk-ant-...)"
                style="flex:1; padding:10px 14px; border:1px solid var(--line); border-radius:999px; font-size:13px; font-family:inherit;">
        `;
        errEl.after(landingKeyRow);
        errEl.textContent = 'One thing first: an Anthropic API key (platform.claude.com). Stored locally only.';
        return;
    }
    if (landingKeyRow) {
        const key = landingKeyRow.querySelector('#landing-key').value.trim();
        if (key) await ipcRenderer.invoke('ai-set-config', { apiKey: key });
        const check = await ipcRenderer.invoke('ai-get-config');
        if (!check.hasApiKey) { errEl.textContent = 'Paste your API key first.'; return; }
    }

    try {
        await startSession(prompt);
    } catch (err) {
        document.body.classList.remove('editor');
        errEl.textContent = cleanIpcError(err);
    }
}

$('btn-import-hero').addEventListener('click', importOBJDialog);
$('btn-import').addEventListener('click', importOBJDialog);
$('btn-export').addEventListener('click', exportAD2);

// chat input
const chatInput = $('chat-input');
chatInput.addEventListener('input', () => {
    chatInput.style.height = 'auto';
    chatInput.style.height = Math.min(90, chatInput.scrollHeight) + 'px';
});
chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitChat();
    }
});
$('btn-send').addEventListener('click', submitChat);
$('btn-stop').addEventListener('click', () => ipcRenderer.invoke('agent-stop'));

function submitChat() {
    const text = chatInput.value.trim();
    if (!text) return;
    chatInput.value = '';
    chatInput.style.height = 'auto';
    sendFollowUp(text);
}

// side tabs
document.querySelectorAll('.side-tab').forEach(tab => {
    tab.addEventListener('click', () => {
        document.querySelectorAll('.side-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.pane').forEach(p => p.classList.remove('active'));
        tab.classList.add('active');
        $(`pane-${tab.dataset.pane}`).classList.add('active');
        if (tab.dataset.pane === 'model') updateModelPane();
    });
});

// view mode toggle + gizmo
$('mode-live').addEventListener('click', () => setViewMode('live'));
$('mode-cad').addEventListener('click', () => setViewMode('cad'));
document.querySelectorAll('#gizmo button').forEach(b => {
    b.addEventListener('click', () => setViewPreset(b.dataset.view));
});

// re-pack when export-relevant params change
$('p-maxprops').addEventListener('change', () => { cadDirty = true; });

// ── Boot ────────────────────────────────────────────────────────────
init();
initConfig();
initGmodStatus();
