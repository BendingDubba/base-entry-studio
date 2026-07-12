// Base Entry Studio — generate rule-compliant GMod entrances, then edit by hand.
// Blender-ish editor: click-select, gizmo move/rotate with grid+angle snap,
// prop mounting, grouping, undo/redo, rebindable keys.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const CELL = 47.45 / 4; // 11.8625 world grid unit

// ── three setup ─────────────────────────────────────────────────────
const renderer = new THREE.WebGLRenderer({ canvas: $('view'), antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xf3ede3);
scene.fog = new THREE.Fog(0xf3ede3, 2600, 9000);
const camera = new THREE.PerspectiveCamera(55, 1, 1, 40000);
camera.position.set(320, 260, 360);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

scene.add(new THREE.HemisphereLight(0xfff3e0, 0xb89a78, 1.1));
const sun = new THREE.DirectionalLight(0xffe8cc, 1.15);
sun.position.set(300, 600, 220); sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -900, right: 900, top: 900, bottom: -900, far: 3000 });
sun.shadow.bias = -0.0005; scene.add(sun);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(9000, 9000), new THREE.ShadowMaterial({ opacity: 0.16 }));
ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; scene.add(ground);
let grid = new THREE.GridHelper(4000, 80, 0xd8ab84, 0xe4d5bd);
scene.add(grid);

function applyTheme(dark) {
    document.body.classList.toggle('dark', dark);
    localStorage.setItem('be_theme', dark ? 'dark' : 'light');
    const bg = dark ? 0x171310 : 0xf3ede3;
    scene.background.setHex(bg);
    scene.fog.color.setHex(bg);
    scene.remove(grid); grid.geometry.dispose(); grid.material.dispose();
    grid = dark ? new THREE.GridHelper(4000, 80, 0x5a4530, 0x342a1c) : new THREE.GridHelper(4000, 80, 0xd8ab84, 0xe4d5bd);
    scene.add(grid);
}

// container holds everything in SOURCE space (Z up). rotate -90° about X so
// Source (x,y,z) displays as three (x, z, -y).
const world = new THREE.Group();
world.rotation.x = -Math.PI / 2;
scene.add(world);

// ── source-angle <-> quaternion ─────────────────────────────────────
function angleMatrixRows(p, y, r) {
    const d = Math.PI / 180, sy = Math.sin(y * d), cy = Math.cos(y * d), sp = Math.sin(p * d), cp = Math.cos(p * d), sr = Math.sin(r * d), cr = Math.cos(r * d);
    return [
        [cp * cy, sr * sp * cy - cr * sy, cr * sp * cy + sr * sy],
        [cp * sy, sr * sp * sy + cr * cy, cr * sp * sy - sr * cy],
        [-sp, sr * cp, cr * cp],
    ];
}
function quatFromAngle(p, y, r) {
    const R = angleMatrixRows(p, y, r);
    const m = new THREE.Matrix4();
    m.set(R[0][0], R[0][1], R[0][2], 0, R[1][0], R[1][1], R[1][2], 0, R[2][0], R[2][1], R[2][2], 0, 0, 0, 0, 1);
    return new THREE.Quaternion().setFromRotationMatrix(m);
}
function angleFromQuat(q) {
    const m = new THREE.Matrix4().makeRotationFromQuaternion(q);
    const e = m.elements; // column-major: R[i][j] = e[i + 4j]
    const R = (i, j) => e[i + 4 * j];
    let yaw = Math.atan2(R(1, 0), R(0, 0));
    let pitch = Math.atan2(-R(2, 0), Math.hypot(R(0, 0), R(1, 0)));
    let roll = Math.atan2(R(2, 1), R(2, 2));
    const deg = (x) => x * 180 / Math.PI;
    return [deg(pitch), deg(yaw), deg(roll)];
}
function rotVec(p, y, r, v) {
    const R = angleMatrixRows(p, y, r);
    return [R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2], R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2], R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2]];
}
function absRotVec(p, y, r, v) {
    const R = angleMatrixRows(p, y, r), a = Math.abs;
    return [a(R[0][0]) * v[0] + a(R[0][1]) * v[1] + a(R[0][2]) * v[2], a(R[1][0]) * v[0] + a(R[1][1]) * v[1] + a(R[1][2]) * v[2], a(R[2][0]) * v[0] + a(R[2][1]) * v[1] + a(R[2][2]) * v[2]];
}

// ── data ────────────────────────────────────────────────────────────
let catalog = null, modelInfo = {}, materials = [];
let props = [];          // editable model: [{id,model,pos[3],angle[3],color[3],alpha,material,role,group}]
const meshes = new Map(); // id -> THREE.Mesh
let selected = new Set();
let groups = [];         // [{id,name,ids:[]}]
let nextId = 1, nextGroup = 1;

function infoFor(model) { return modelInfo[model] || { w: 24, l: 24, t: 3, center: [0, 0, 0] }; }

// ── mesh build ──────────────────────────────────────────────────────
const texCache = new Map();
async function gmodTexture(name) {
    if (!name) return null;
    if (texCache.has(name)) return texCache.get(name);
    const pr = (async () => {
        const res = await fetch('/api/gmod/tex?name=' + encodeURIComponent(name));
        if (!res.ok) return null;
        const w = +res.headers.get('x-tex-width'), h = +res.headers.get('x-tex-height');
        const rgba = new Uint8ClampedArray(await res.arrayBuffer());
        const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
        cv.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);
        const t = new THREE.CanvasTexture(cv);
        t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;
        return t;
    })();
    texCache.set(name, pr); return pr;
}

// real model geometry, shared per model (translated so origin = hull centre)
const geoCache = new Map(); // model -> Promise<THREE.BufferGeometry|null>
function modelGeometry(model) {
    if (geoCache.has(model)) return geoCache.get(model);
    const pr = (async () => {
        try {
            const res = await fetch('/api/model/mesh?model=' + encodeURIComponent(model));
            if (!res.ok) return null;
            const buf = await res.arrayBuffer();
            const dv = new DataView(buf);
            const nv = dv.getUint32(0, true), ni = dv.getUint32(4, true);
            let o = 8;
            const pos = new Float32Array(buf.slice(o, o + nv * 12)); o += nv * 12;
            const nrm = new Float32Array(buf.slice(o, o + nv * 12)); o += nv * 12;
            const uv = new Float32Array(buf.slice(o, o + nv * 8)); o += nv * 8;
            const idx = new Uint32Array(buf.slice(o, o + ni * 4));
            const g = new THREE.BufferGeometry();
            g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
            g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
            g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
            g.setIndex(new THREE.BufferAttribute(idx, 1));
            const c = infoFor(model).center || [0, 0, 0];
            g.translate(-c[0], -c[1], -c[2]);
            return g;
        } catch { return null; }
    })();
    geoCache.set(model, pr);
    return pr;
}

// ── tiny dependency-free tween helper ────────────────────────────────
const tweens = [];
function easeOutBack(t) { const c = 1.7; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); }
function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }
function tween(duration, onUpdate, onDone, ease) {
    const t0 = performance.now();
    const rec = { t0, duration, onUpdate, onDone, ease: ease || easeOutCubic };
    tweens.push(rec);
    return rec;
}
function updateTweens(now) {
    for (let i = tweens.length - 1; i >= 0; i--) {
        const tw = tweens[i];
        const k = Math.min(1, (now - tw.t0) / tw.duration);
        tw.onUpdate(tw.ease(k));
        if (k >= 1) { tw.onDone?.(); tweens.splice(i, 1); }
    }
}

function buildMesh(p) {
    const info = infoFor(p.model);
    const geo = new THREE.BoxGeometry(info.w, info.l, info.t);
    const col = new THREE.Color(`rgb(${p.color[0]},${p.color[1]},${p.color[2]})`);
    const mat = new THREE.MeshPhysicalMaterial({ color: col, roughness: 0.42, metalness: 0.04, clearcoat: 0.18, clearcoatRoughness: 0.35 });
    if (p.alpha < 255) { mat.transparent = true; mat.opacity = p.alpha / 255; }
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.position.set(p.pos[0], p.pos[1], p.pos[2]);
    mesh.quaternion.copy(quatFromAngle(p.angle[0], p.angle[1], p.angle[2]));
    mesh.userData.propId = p.id;
    world.add(mesh);
    meshes.set(p.id, mesh);
    // outline
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.14 }));
    mesh.add(edges); mesh.userData.edges = edges;
    // swap the hull box for the real render mesh once it loads
    modelGeometry(p.model).then(g => {
        if (!g || meshes.get(p.id) !== mesh) return;
        mesh.geometry = g; mesh.userData.sharedGeo = true;
        mesh.material.side = THREE.DoubleSide;
        if (mesh.userData.edges) { mesh.remove(mesh.userData.edges); mesh.userData.edges.geometry.dispose(); mesh.userData.edges = null; }
        if (mesh.material.map) { mesh.material.map.repeat.set(1, 1); mesh.material.needsUpdate = true; }
        geo.dispose();
    });
    if (p.material) gmodTexture(p.material).then(tex => {
        if (!tex || !meshes.has(p.id)) return;
        const t = tex.clone(); t.needsUpdate = true;
        if (mesh.userData.sharedGeo) t.repeat.set(1, 1);
        else {
            const big = [info.w, info.l, info.t].sort((a, b) => b - a);
            t.repeat.set(Math.max(1, Math.round(big[0] / 48)), Math.max(1, Math.round(big[1] / 48)));
        }
        mat.map = t; mat.color.setHex(0xffffff); mat.needsUpdate = true;
    });
    applyHideRoof(mesh, p);
    return mesh;
}

function disposeMesh(id) {
    const m = meshes.get(id); if (!m) return;
    m.userData.edges?.geometry.dispose();
    if (!m.userData.sharedGeo) m.geometry.dispose(); // real model geometry is shared via geoCache
    m.material.map?.dispose(); m.material.dispose();
    world.remove(m); meshes.delete(id);
}

// build + a quick scale-in pop so freshly placed props read as "just landed"
function popIn(id) {
    const p = props.find(pp => pp.id === id); if (!p) return;
    const mesh = buildMesh(p);
    mesh.scale.setScalar(0.05);
    tween(220, k => mesh.scale.setScalar(0.05 + 0.95 * k), () => mesh.scale.setScalar(1), easeOutBack);
    return mesh;
}

// brief emissive pulse on newly-selected props, on top of the resting highlight
function pulseSelect(id) {
    const m = meshes.get(id); if (!m) return;
    tween(260, k => { m.material.emissiveIntensity = 0.5 + 0.9 * (1 - k); }, () => { m.material.emissiveIntensity = 0.5; }, easeOutCubic);
}

function rebuildAll() {
    for (const id of [...meshes.keys()]) disposeMesh(id);
    for (const p of props) buildMesh(p);
    refreshSelectionVisual();
    updateStats();
}

function applyHideRoof(mesh, p) { if ($('c-hideroof').checked && p.role === 'ceiling') mesh.visible = false; }

// ── selection ───────────────────────────────────────────────────────
let prevSelected = new Set();
function refreshSelectionVisual() {
    for (const [id, m] of meshes) {
        const on = selected.has(id);
        m.material.emissive.setHex(on ? 0x2f6fd0 : 0x000000);
        m.material.emissiveIntensity = on ? 0.5 : 0;
        if (m.userData.edges) m.userData.edges.material.color.setHex(on ? 0x2f6fd0 : 0x000000);
        if (on && !prevSelected.has(id)) pulseSelect(id);
    }
    prevSelected = new Set(selected);
    updateSelPanel();
    updateGizmo();
    updateStats();
    renderOutliner();
}

// ── outliner (scene tree) ───────────────────────────────────────────
function renderOutliner() {
    const el = $('outliner'); if (!el) return; el.innerHTML = '';
    if (!props.length) { el.innerHTML = '<div class="hint" style="padding:8px">No props yet. Generate, mount, or import.</div>'; return; }
    const grouped = new Map(), loose = [];
    for (const p of props) { if (p.group) { if (!grouped.has(p.group)) grouped.set(p.group, []); grouped.get(p.group).push(p); } else loose.push(p); }
    const clampByte = (v) => Math.max(0, Math.min(255, Number(v) || 0));
    const row = (p) => {
        const d = document.createElement('div'); d.className = 'oitem' + (selected.has(p.id) ? ' sel' : '');
        const vis = meshes.get(p.id)?.visible !== false;
        // built with DOM APIs (not innerHTML) — model/role/color can come from an imported
        // dupe/.dupedit file, which is untrusted input and must never reach innerHTML raw
        const sw = document.createElement('span'); sw.className = 'sw';
        sw.style.background = `rgb(${clampByte(p.color[0])},${clampByte(p.color[1])},${clampByte(p.color[2])})`;
        const nm = document.createElement('span'); nm.className = 'nm';
        nm.textContent = String(p.model || '').split('/').pop().replace('.mdl', '');
        const rl = document.createElement('span'); rl.className = 'rl';
        rl.textContent = String(p.role || '');
        const eye = document.createElement('span'); eye.className = 'eye';
        eye.textContent = vis ? '●' : '○';
        d.append(sw, nm, rl, eye);
        d.addEventListener('click', (e) => {
            if (e.target.classList.contains('eye')) { const m = meshes.get(p.id); if (m) m.visible = !m.visible; renderOutliner(); return; }
            if (e.shiftKey) toggleSel(p.id); else selectOnly(p.id);
        });
        return d;
    };
    for (const [gid, ps] of grouped) { const g = groups.find(x => x.id === gid); const h = document.createElement('div'); h.className = 'ogroup'; h.textContent = (g ? g.name : 'group') + ` · ${ps.length}`; el.appendChild(h); for (const p of ps) el.appendChild(row(p)); }
    if (grouped.size && loose.length) { const h = document.createElement('div'); h.className = 'ogroup'; h.textContent = 'ungrouped'; el.appendChild(h); }
    for (const p of loose) el.appendChild(row(p));
}

function selectOnly(id) { selected = new Set(id != null ? [id] : []); refreshSelectionVisual(); }
function toggleSel(id) { selected.has(id) ? selected.delete(id) : selected.add(id); refreshSelectionVisual(); }
function selectGroupOf(id) {
    const g = groups.find(g => g.ids.includes(id));
    if (g) { selected = new Set(g.ids); } else { selected = new Set([id]); }
    refreshSelectionVisual();
}

function thumbURL(name, size = 64) { return '/api/gmod/thumb?name=' + encodeURIComponent(name) + '&size=' + size; }
function setSwatch(id, name) {
    const img = $(id);
    if (!name) { img.classList.add('empty'); img.removeAttribute('src'); return; }
    img.classList.remove('empty'); img.src = thumbURL(name, 44);
    img.onerror = () => { img.classList.add('empty'); img.removeAttribute('src'); };
}

function updateSelPanel() {
    $('selcount').textContent = selected.size ? `(${selected.size})` : '';
    const one = selected.size === 1 ? props.find(p => p.id === [...selected][0]) : null;
    $('selbody').style.display = selected.size ? 'none' : 'block';
    $('selprops').style.display = one ? 'block' : 'none';
    if (selected.size && !one) $('selbody').style.display = 'block', $('selbody').textContent = `${selected.size} props selected. Move/rotate together, or group them.`;
    if (one) {
        $('s-model').textContent = one.model.split('/').pop();
        $('s-model').title = one.model;
        $('s-px').value = Math.round(one.pos[0]); $('s-py').value = Math.round(one.pos[1]); $('s-pz').value = Math.round(one.pos[2]);
        $('s-ap').value = Math.round(one.angle[0]); $('s-ay').value = Math.round(one.angle[1]); $('s-ar').value = Math.round(one.angle[2]);
        $('s-color').value = '#' + one.color.map(c => c.toString(16).padStart(2, '0')).join('');
        $('s-mat').value = one.material || '';
        setSwatch('s-matprev', one.material);
        $('s-alpha').value = Math.round((one.alpha / 255) * 100); $('s-alphaval').textContent = Math.round((one.alpha / 255) * 100) + '%';
        $('s-skin').value = one.skin || 0;
        $('s-role').value = one.role === 'e2chip' || one.class === 'gmod_wire_expression2' ? 'e2chip' : (one.role || 'detail');
        const isE2 = one.class === 'gmod_wire_expression2';
        $('e2box').style.display = isE2 ? 'block' : 'none';
        if (isE2) $('s-e2code').value = one.code || '';
    }
}

// ── gizmo (TransformControls) ───────────────────────────────────────
const gizmo = new TransformControls(camera, renderer.domElement);
gizmo.setSize(0.9);
scene.add(gizmo.getHelper ? gizmo.getHelper() : gizmo);
const pivot = new THREE.Object3D(); world.add(pivot);
let tool = 'select';

gizmo.addEventListener('dragging-changed', (e) => {
    controls.enabled = !e.value;
    if (e.value) beginDrag(); else endDrag();
});
let dragKids = [], dragStartPivot = null, ctrlDown = false;
window.addEventListener('keydown', e => { if (e.key === 'Control') ctrlDown = true; });
window.addEventListener('keyup', e => { if (e.key === 'Control') ctrlDown = false; });
// hold Ctrl while dragging Move -> lock to the axis pushed along most
gizmo.addEventListener('objectChange', () => {
    if (tool === 'translate' && ctrlDown && dragStartPivot) {
        const d = pivot.position.clone().sub(dragStartPivot);
        const ax = Math.abs(d.x) >= Math.abs(d.y) && Math.abs(d.x) >= Math.abs(d.z) ? 'x' : (Math.abs(d.y) >= Math.abs(d.z) ? 'y' : 'z');
        pivot.position.copy(dragStartPivot); pivot.position[ax] += d[ax];
    }
});
function snapMode() { return $('c-snapmode').value; }
function aabbHalf(p) { const i = infoFor(p.model); return absRotVec(p.angle[0], p.angle[1], p.angle[2], [i.w, i.l, i.t]).map(v => v / 2); }
function snapNearest(p, pos) {
    const TH = 8, half = aabbHalf(p), others = props.filter(o => o.id !== p.id), out = pos.slice();
    for (let i = 0; i < 3; i++) {
        const cands = [Math.round(pos[i] / CELL) * CELL];
        for (const o of others) { const oh = aabbHalf(o), oc = o.pos[i]; cands.push(oc, oc + oh[i] + half[i], oc - oh[i] - half[i], oc + oh[i] - half[i], oc - oh[i] + half[i]); }
        let best = out[i], bd = TH + 0.001;
        for (const c of cands) { const d = Math.abs(c - pos[i]); if (d < bd) { bd = d; best = c; } }
        out[i] = best;
    }
    return out;
}
function beginDrag() {
    pushHistory();
    dragKids = [...selected].map(id => meshes.get(id)).filter(Boolean);
    for (const m of dragKids) pivot.attach(m);
    dragStartPivot = pivot.position.clone();
}
function endDrag() {
    const mode = snapMode();
    for (const m of dragKids) {
        world.attach(m);
        const p = props.find(pp => pp.id === m.userData.propId);
        if (!p) continue;
        let a = angleFromQuat(m.quaternion);
        if (mode === 'grid') a = a.map(v => Math.round(v / 90) * 90);
        p.angle = a.map(v => +v.toFixed(2));
        m.quaternion.copy(quatFromAngle(p.angle[0], p.angle[1], p.angle[2]));
        let pos = [m.position.x, m.position.y, m.position.z];
        if (mode === 'grid') pos = pos.map(v => Math.round(v / CELL) * CELL);
        else if (mode === 'nearest') pos = snapNearest(p, pos);
        p.pos = pos; m.position.set(pos[0], pos[1], pos[2]);
    }
    dragKids = []; dragStartPivot = null;
    pivot.position.set(0, 0, 0); pivot.quaternion.identity();
    updateGizmo(); updateSelPanel(); updateStats(); renderOutliner();
}
function updateGizmo() {
    if (tool === 'select' || selected.size === 0) { gizmo.detach(); return; }
    // pivot at centroid
    const c = [0, 0, 0]; let n = 0;
    for (const id of selected) { const p = props.find(pp => pp.id === id); if (p) { c[0] += p.pos[0]; c[1] += p.pos[1]; c[2] += p.pos[2]; n++; } }
    if (!n) { gizmo.detach(); return; }
    pivot.position.set(c[0] / n, c[1] / n, c[2] / n); pivot.quaternion.identity();
    gizmo.attach(pivot);
    gizmo.setMode(tool);
    gizmo.setSpace($('c-local').checked ? 'local' : 'world');
    const grid = snapMode() === 'grid';
    gizmo.setTranslationSnap(grid ? CELL : null);
    gizmo.setRotationSnap(grid ? Math.PI / 2 : null);
}
function setTool(t) {
    tool = t;
    document.querySelectorAll('#toolseg button').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
    updateGizmo();
    hud();
}

// ── picking ─────────────────────────────────────────────────────────
const ray = new THREE.Raycaster();
let downXY = null;
renderer.domElement.addEventListener('pointerdown', (e) => { if (e.button === 0) downXY = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', (e) => {
    if (e.button !== 0 || !downXY) return;
    const moved = Math.abs(e.clientX - downXY[0]) + Math.abs(e.clientY - downXY[1]);
    downXY = null;
    if (moved > 4) return;                 // was an orbit drag
    if (gizmo.dragging || gizmo.axis) return;
    const r = renderer.domElement.getBoundingClientRect();
    const nx = ((e.clientX - r.left) / r.width) * 2 - 1, ny = -((e.clientY - r.top) / r.height) * 2 + 1;
    ray.setFromCamera({ x: nx, y: ny }, camera);
    const hit = ray.intersectObjects([...meshes.values()], false)[0];
    if (!hit) { if (!e.shiftKey) selectOnly(null); return; }
    const id = hit.object.userData.propId;
    if (e.shiftKey) toggleSel(id);
    else if (e.ctrlKey) selectGroupOf(id);
    else selectOnly(id);
});

// ── history ─────────────────────────────────────────────────────────
let undoStack = [], redoStack = [];
function snapshot() { return JSON.stringify({ props, groups, nextId, nextGroup }); }
function pushHistory() { undoStack.push(snapshot()); if (undoStack.length > 100) undoStack.shift(); redoStack = []; scheduleAutosave(); }
function restore(s) { const o = JSON.parse(s); props = o.props; groups = o.groups; nextId = o.nextId; nextGroup = o.nextGroup; selected = new Set([...selected].filter(id => props.some(p => p.id === id))); rebuildAll(); renderGroups(); scheduleAutosave(); }
function undo() { if (!undoStack.length) return; redoStack.push(snapshot()); restore(undoStack.pop()); toast('undo'); }
function redo() { if (!redoStack.length) return; undoStack.push(snapshot()); restore(redoStack.pop()); toast('redo'); }

// ── edit ops ────────────────────────────────────────────────────────
function duplicateSel() {
    if (!selected.size) return; pushHistory();
    const add = [];
    for (const id of selected) { const p = props.find(pp => pp.id === id); if (!p) continue; const c = JSON.parse(JSON.stringify(p)); c.id = nextId++; c.pos = [c.pos[0] + CELL, c.pos[1] + CELL, c.pos[2]]; c.group = null; props.push(c); add.push(c.id); buildMesh(c); }
    selected = new Set(add); refreshSelectionVisual(); updateStats(); toast('duplicated ' + add.length);
}
let propClipboard = null;
function copySel() {
    if (!selected.size) return toast('nothing selected');
    propClipboard = [...selected].map(id => props.find(p => p.id === id)).filter(Boolean).map(p => JSON.parse(JSON.stringify(p)));
    toast('copied ' + propClipboard.length);
}
function cutSel() { if (!selected.size) return; copySel(); deleteSel(); toast('cut ' + propClipboard.length); }
function pasteClip() {
    if (!propClipboard || !propClipboard.length) return toast('clipboard empty');
    pushHistory();
    const add = [];
    for (const c of propClipboard) {
        const p = JSON.parse(JSON.stringify(c));
        p.id = nextId++; p.group = null; p.pos = [p.pos[0] + CELL, p.pos[1] + CELL, p.pos[2]];
        props.push(p); buildMesh(p); add.push(p.id);
    }
    selected = new Set(add); refreshSelectionVisual(); updateStats(); toast('pasted ' + add.length);
}
function deleteSel() {
    if (!selected.size) return; pushHistory();
    for (const id of selected) { disposeMesh(id); const i = props.findIndex(p => p.id === id); if (i >= 0) props.splice(i, 1); }
    for (const g of groups) g.ids = g.ids.filter(id => !selected.has(id));
    groups = groups.filter(g => g.ids.length);
    selected = new Set(); refreshSelectionVisual(); renderGroups(); updateStats(); toast('deleted');
}
async function ensureModelInfo(model) {
    if (modelInfo[model]) return modelInfo[model];
    try {
        const info = await (await fetch('/api/model/info?model=' + encodeURIComponent(model))).json();
        if (info && info.w) modelInfo[model] = { model, name: model.split('/').pop().replace('.mdl', ''), w: info.w, l: info.l, t: info.t, center: info.center || [0, 0, 0], cat: 'prop' };
    } catch { /* fall back to default box */ }
    return modelInfo[model];
}
async function mountProp(model, extra = {}) {
    await ensureModelInfo(model);
    pushHistory();
    const info = infoFor(model);
    const t = controls.target.clone(); // three
    const src = [t.x, -t.z, Math.max(info.t / 2, t.y)]; // three->source (x, -z, y)
    const snap = (v) => Math.round(v / CELL) * CELL;
    const p = Object.assign({ id: nextId++, model, pos: [snap(src[0]), snap(src[1]), snap(src[2])], angle: [0, 0, 0], color: [200, 200, 200], alpha: 255, material: null, skin: 0, role: 'detail', group: null }, extra);
    props.push(p); popIn(p.id); selectOnly(p.id); setTool('translate'); updateStats(); toast('mounted ' + model.split('/').pop());
    return p;
}

// ── groups ──────────────────────────────────────────────────────────
function groupSel() {
    if (selected.size < 1) return; pushHistory();
    const g = { id: nextGroup++, name: 'group ' + (groups.length + 1), ids: [...selected] };
    for (const id of selected) { const p = props.find(pp => pp.id === id); if (p) p.group = g.id; }
    groups.push(g); renderGroups(); toast('grouped ' + g.ids.length);
}
function ungroupSel() {
    pushHistory();
    const gids = new Set([...selected].map(id => props.find(p => p.id === id)?.group).filter(Boolean));
    for (const p of props) if (gids.has(p.group)) p.group = null;
    groups = groups.filter(g => !gids.has(g.id)); renderGroups(); toast('ungrouped');
}
function renderGroups() {
    const el = $('grouplist'); el.innerHTML = '';
    if (!groups.length) { el.innerHTML = '<div class="hint">No groups yet.</div>'; return; }
    for (const g of groups) {
        const d = document.createElement('div'); d.className = 'g';
        // g.name can come from an imported .dupedit file — untrusted, never innerHTML it raw
        const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = String(g.name || 'group');
        const count = document.createElement('span'); count.style.cssText = 'color:var(--soft);font-size:10px'; count.textContent = String((g.ids || []).length);
        d.append(nm, count);
        const sel = document.createElement('button'); sel.textContent = 'select'; sel.onclick = () => { selected = new Set(g.ids); refreshSelectionVisual(); };
        const hide = document.createElement('button'); hide.textContent = 'hide'; hide.onclick = () => { const vis = meshes.get(g.ids[0])?.visible; g.ids.forEach(id => { const m = meshes.get(id); if (m) m.visible = !vis; }); };
        d.append(sel, hide); el.appendChild(d);
    }
}

// ── stats / export ──────────────────────────────────────────────────
function updateStats() {
    const doors = props.filter(p => p.role === 'fading_door').length;
    const holes = new Set(props.filter(p => p.role === 'shooting_window').map(p => Math.round(p.pos[0] / 24))).size;
    $('stats').textContent = `${props.length} props · ${selected.size} selected · ${groups.length} groups`;
    hud();
}
function computeExportProp(p) {
    const info = infoFor(p.model);
    const off = rotVec(p.angle[0], p.angle[1], p.angle[2], info.center || [0, 0, 0]);
    const aabb = absRotVec(p.angle[0], p.angle[1], p.angle[2], [info.w, info.l, info.t]);
    return { model: p.model, pos: [p.pos[0] - off[0], p.pos[1] - off[1], p.pos[2] - off[2]], angle: p.angle, color: p.color, alpha: p.alpha, material: p.material, skin: p.skin || 0, class: p.class || null, code: p.code || null, vcenter: p.pos, wdims: aabb };
}
function exportName() {
    const n = ($('exportname').value || '').trim() || buildName || 'base entry';
    return n.replace(/[\\/:*?"<>|]/g, '_');
}
function setBuildName(n) { buildName = n; $('exportname').value = n; }
$('btn-export').addEventListener('click', async () => {
    if (!props.length) return toast('nothing to export');
    toast('encoding…');
    const payload = props.map(computeExportProp);
    const res = await fetch('/api/export/ad2', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: exportName(), props: payload, options: { weld: true, zOffset: -160 } }) });
    const out = await res.json();
    if (!res.ok) return toast('export failed: ' + (out.error || res.status));
    if (out.saved) toast(`saved ${out.props} props → advdupe2/baseentry`);
    else { const bytes = Uint8Array.from(atob(out.base64), c => c.charCodeAt(0)); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([bytes], { type: 'text/plain' })); a.download = out.fileName; a.click(); toast(`downloaded ${out.props} props`); }
});

// ── .dupedit project files (plain JSON, not AD2-encoded) + autosave ──
function dupeditState() {
    const models = {};
    for (const p of props) { const i = modelInfo[p.model]; if (i) models[p.model] = { w: i.w, l: i.l, t: i.t, center: i.center }; }
    return { format: 'dupedit', version: 1, savedAt: new Date().toISOString(), name: exportName(), props, groups, nextId, nextGroup, models };
}
// .dupedit files are loaded straight from disk, bypassing the server entirely — a shared
// file could carry a crafted `model`/`name` string, so validate before it ever reaches the
// DOM (renderOutliner/renderGroups render these safely too, but don't trust either alone)
const MODEL_RE = /^models\/[a-z0-9_/.\-]{1,180}\.mdl$/i;
const isSafeModel = (m) => typeof m === 'string' && MODEL_RE.test(m) && !m.includes('..');
const vec3 = (a, def) => Array.isArray(a) && a.length >= 3 && a.slice(0, 3).every(Number.isFinite) ? a.slice(0, 3) : def;
function loadDupeditObj(o, srcLabel) {
    if (!o || o.format !== 'dupedit' || !Array.isArray(o.props)) { toast('not a valid .dupedit file'); return false; }
    const cleanProps = o.props
        .filter(p => p && isSafeModel(p.model) && Number.isFinite(p.id))
        .map(p => ({
            id: p.id, model: p.model, pos: vec3(p.pos, [0, 0, 0]), angle: vec3(p.angle, [0, 0, 0]),
            color: vec3(p.color, [200, 200, 200]).map(c => Math.max(0, Math.min(255, Math.round(c)))),
            alpha: Number.isFinite(p.alpha) ? Math.max(0, Math.min(255, p.alpha)) : 255,
            material: typeof p.material === 'string' ? p.material.slice(0, 300) : null,
            skin: Number.isFinite(p.skin) ? p.skin : 0,
            role: typeof p.role === 'string' ? p.role.slice(0, 60) : 'detail',
            class: typeof p.class === 'string' ? p.class.slice(0, 100) : null,
            code: typeof p.code === 'string' ? p.code.slice(0, 20000) : null,
            group: Number.isFinite(p.group) ? p.group : null,
        }));
    if (!cleanProps.length) { toast('no valid props found in file'); return false; }
    pushHistory();
    for (const [m, i] of Object.entries(o.models || {})) {
        if (isSafeModel(m) && !modelInfo[m] && i && Number.isFinite(i.w)) modelInfo[m] = { model: m, name: m.split('/').pop().replace('.mdl', ''), w: i.w, l: i.l, t: i.t, center: vec3(i.center, [0, 0, 0]), cat: 'prop' };
    }
    props = cleanProps;
    groups = Array.isArray(o.groups) ? o.groups.filter(g => g && Number.isFinite(g.id) && Array.isArray(g.ids)).map(g => ({ id: g.id, name: typeof g.name === 'string' ? g.name.slice(0, 100) : 'group', ids: g.ids.filter(Number.isFinite) })) : [];
    nextId = Number.isFinite(o.nextId) ? o.nextId : props.reduce((m, p) => Math.max(m, p.id), 0) + 1;
    nextGroup = Number.isFinite(o.nextGroup) ? o.nextGroup : groups.length + 1;
    selected = new Set();
    setBuildName(typeof o.name === 'string' ? o.name.slice(0, 200) : 'base entry');
    rebuildAll(); renderGroups(); frame();
    toast(`loaded ${props.length} props from ${srcLabel}`);
    return true;
}
$('btn-savedupedit').addEventListener('click', () => {
    if (!props.length) return toast('nothing to save');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(dupeditState(), null, 1)], { type: 'application/json' }));
    a.download = exportName() + '.dupedit';
    a.click();
    toast('saved ' + a.download);
});
$('btn-loaddupedit').addEventListener('click', () => $('dupedit-file').click());
$('dupedit-file').addEventListener('change', async () => {
    const f = $('dupedit-file').files[0]; if (!f) return; $('dupedit-file').value = '';
    try { loadDupeditObj(JSON.parse(await f.text()), f.name); }
    catch (e) { toast('could not read file: ' + e.message); }
});

let autosaveT = null;
function scheduleAutosave() {
    clearTimeout(autosaveT);
    autosaveT = setTimeout(() => {
        try {
            localStorage.setItem('be_autosave', JSON.stringify(dupeditState()));
            $('autosave-line').textContent = 'autosaved ' + new Date().toLocaleTimeString();
        } catch { /* storage full — skip */ }
    }, 1500);
}
setInterval(scheduleAutosave, 30000);
// non-blocking restore prompt (native confirm() is jarring and can't be dismissed by automation)
function showRestoreBanner(o) {
    const when = o.savedAt ? new Date(o.savedAt).toLocaleString() : 'earlier';
    const bar = document.createElement('div');
    bar.id = 'restore-banner';
    bar.style.cssText = 'position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:30;background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-lg);padding:10px 14px;display:flex;align-items:center;gap:10px;font-size:12px;color:var(--ink);animation:fadein .2s ease';
    bar.innerHTML = `<span>Restore your previous session? (${o.props.length} props, autosaved ${when})</span>`;
    const restoreBtn = document.createElement('button'); restoreBtn.className = 'btn'; restoreBtn.style.cssText = 'width:auto;padding:6px 12px'; restoreBtn.textContent = 'Restore';
    const freshBtn = document.createElement('button'); freshBtn.className = 'btn ghost'; freshBtn.style.cssText = 'width:auto;padding:6px 12px'; freshBtn.textContent = 'Start fresh';
    restoreBtn.onclick = () => { bar.remove(); loadDupeditObj(o, 'autosave'); };
    freshBtn.onclick = () => { bar.remove(); generate(); };
    bar.append(restoreBtn, freshBtn);
    stage.appendChild(bar);
}
function tryRestoreAutosave() {
    let o = null;
    try { o = JSON.parse(localStorage.getItem('be_autosave')); } catch { }
    if (!o || o.format !== 'dupedit' || !Array.isArray(o.props) || !o.props.length) return false;
    showRestoreBanner(o);
    return true;
}

// ── generate ────────────────────────────────────────────────────────
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function genOpts() {
    return {
        widthCells: +$('c-width').value, heightCells: +$('c-height').value, lengthBlocks: +$('c-length').value,
        doors: +$('c-doors').value, holes: +$('c-holes').value, solo: $('c-solo').checked,
        wallColor: hexToRgb($('c-wallcolor').value), doorColor: hexToRgb($('c-doorcolor').value),
        wallMaterial: $('c-wallmat').value || null, doorMaterial: $('c-doormat').value || null,
        wallSkin: +$('c-wallskin').value || 0, doorSkin: +$('c-doorskin').value || 0,
        roof: $('c-roof').checked, reinforced: $('c-reinforced').checked,
    };
}
const STYLE_PRESETS = {
    basic: { wallColor: '#d6d3cd', doorColor: '#b05c3a', wallSkin: 0, doorSkin: 0 },
    plastic: { wallColor: '#f0ece2', doorColor: '#c8493f', wallSkin: 1, doorSkin: 1 },
    steel: { wallColor: '#9aa0a6', doorColor: '#e0a622', wallSkin: 2, doorSkin: 2 },
    concrete: { wallColor: '#b7b2a6', doorColor: '#3a4a5c', wallSkin: 0, doorSkin: 0, wallMatHint: 'concrete', doorMatHint: 'metal' },
    wood: { wallColor: '#8a6a4a', doorColor: '#4a3222', wallSkin: 0, doorSkin: 0, wallMatHint: 'wood', doorMatHint: 'wood' },
};
function pickMaterial(hint) {
    if (!hint || !materials.length) return '';
    const m = materials.find(m => m.name.toLowerCase().includes(hint));
    return m ? m.name : '';
}
function applyStylePreset(name) {
    const s = STYLE_PRESETS[name]; if (!s) return;
    $('c-wallcolor').value = s.wallColor; $('c-doorcolor').value = s.doorColor;
    $('c-wallskin').value = s.wallSkin; $('c-doorskin').value = s.doorSkin;
    if (s.wallMatHint) setSelVal($('c-wallmat'), pickMaterial(s.wallMatHint));
    if (s.doorMatHint) setSelVal($('c-doormat'), pickMaterial(s.doorMatHint));
    document.querySelectorAll('#styleseg button').forEach(b => b.classList.toggle('on', b.dataset.style === name));
    syncGenSwatches();
    toast(`style: ${name}`);
}
document.querySelectorAll('#styleseg button').forEach(b => b.addEventListener('click', () => applyStylePreset(b.dataset.style)));
function genLabels() {
    $('v-width').textContent = `${(+$('c-width').value * CELL).toFixed(0)}u`;
    $('v-height').textContent = `${(+$('c-height').value * CELL).toFixed(0)}u`;
    $('v-length').textContent = `${$('c-length').value} blk`;
    $('v-doors').textContent = $('c-doors').value; $('v-holes').textContent = $('c-holes').value;
    $('c-doors').max = $('c-solo').checked ? 3 : 2;
}
function loadGenerated(opts, signs) {
    const r = window.BaseEntry.generateEntry(catalog, opts);
    pushHistory();
    props = r.props.map(pr => ({ id: nextId++, model: pr.model, pos: pr.vcenter.slice(), angle: pr.angle.slice(), color: pr.color.slice(), alpha: pr.alpha ?? 255, material: pr.material || null, skin: pr.skin || 0, role: pr.role, group: null }));
    if (Array.isArray(signs)) for (const s of signs) { const m = makeSign(s, r.dims); if (m) props.push(m); }
    groups = []; selected = new Set();
    rebuildAll(); renderGroups(); renderRules(r.rules); frame();
    return r;
}
function generate() { genLabels(); loadGenerated(genOpts()); }

// a KOS / keypad marker plate mounted on a side wall at eye height
function makeSign(s, dims) {
    const B = 47.45, half = dims.width / 2;
    const x = Math.max(24, Math.min(dims.length - 24, (s.block || 1) * B));
    const y = s.wall === 'right' ? -half + 2 : half - 2;
    const color = Array.isArray(s.color) && s.color.length >= 3 ? s.color.map(c => Math.max(0, Math.min(255, Math.round(c)))) : (s.kind === 'keypad' ? [40, 120, 200] : [220, 40, 40]);
    return { id: nextId++, model: 'models/hunter/plates/plate1x1.mdl', pos: [x, y, 55], angle: [0, 0, 90], color, alpha: 255, material: null, skin: 0, role: s.kind === 'keypad' ? 'keypad' : 'sign', group: null };
}

// ── AI design (Claude API) ──────────────────────────────────────────
function rgbToHex(a) { if (!Array.isArray(a) || a.length < 3) return '#d6d3cd'; return '#' + a.slice(0, 3).map(c => Math.max(0, Math.min(255, c | 0)).toString(16).padStart(2, '0')).join(''); }
function setSelVal(sel, val) { if ([...sel.options].some(o => o.value === val)) sel.value = val; }
function applySpec(spec) {
    const ci = (v, lo, hi, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
    $('c-solo').checked = !!spec.solo;
    $('c-width').value = ci(spec.widthCells, 6, 12, 8);
    $('c-height').value = ci(spec.heightCells, 8, 14, 9);
    $('c-length').value = ci(spec.lengthBlocks, 2, 16, 5);
    $('c-doors').value = ci(spec.doors, 1, spec.solo ? 3 : 2, 2);
    $('c-holes').value = ci(spec.holes, 0, 8, 2);
    $('c-wallcolor').value = rgbToHex(spec.wallColor);
    $('c-doorcolor').value = rgbToHex(spec.doorColor);
    setSelVal($('c-wallmat'), spec.wallMaterial || '');
    setSelVal($('c-doormat'), spec.doorMaterial || '');
    syncGenSwatches();
    genLabels();
    setBuildName(spec.name || buildName);
    loadGenerated(genOpts(), spec.signs);
}
let buildName = 'base entry';
async function aiGenerate() {
    const prompt = $('ai-prompt').value.trim(); if (!prompt) return toast('describe the entry first');
    const key = $('ai-key').value.trim(); if (key) { localStorage.setItem('be_key', key); $('ai-key').value = ''; $('ai-key').placeholder = 'key saved (paste to replace)'; }
    const hdr = { 'content-type': 'application/json' }; const k = key || localStorage.getItem('be_key'); if (k) hdr['x-be-key'] = k;
    $('ai-status').textContent = 'Claude is designing… (can take a moment)'; $('btn-ai').disabled = true;
    try {
        const res = await fetch('/api/ai/generate', { method: 'POST', headers: hdr, body: JSON.stringify({ prompt }) });
        const out = await res.json();
        if (out.error) { $('ai-status').textContent = out.error.message; if (out.error.code === 'no_key') toast('add your Anthropic API key'); return; }
        applySpec(out.spec);
        $('ai-status').textContent = out.spec.reasoning || 'done';
        toast(`Claude designed "${out.spec.name || 'entry'}"`);
    } catch (e) { $('ai-status').textContent = 'failed: ' + e.message; }
    finally { $('btn-ai').disabled = false; }
}
function renderRules(rules) {
    const el = $('rules'); el.innerHTML = '';
    const line = (ok, t) => { const d = document.createElement('div'); d.className = ok ? 'ok' : 'no'; d.textContent = t; el.appendChild(d); };
    line(true, rules.two_player_width); line(rules.length_ok, rules.entrance_length);
    line(rules.door_width_ok, 'doors ' + rules.fading_doors); line(rules.holes_ok, rules.shooting_holes);
    line(rules.not_blacked_out, rules.not_blacked_out ? 'entrance distinct from walls' : 'doors too similar');
}

// ── player / hitbox reference (never exported) ──────────────────────
const refs = new THREE.Group(); world.add(refs);
function box(w, l, t, x, y, z, opts) { const g = new THREE.BoxGeometry(w, l, t); const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial(opts)); m.position.set(x, y, z); m.castShadow = true; refs.add(m); return m; }
function addPlayer(y, H) {
    const s = H / 72; const skin = { color: 0xd9a066, roughness: 0.85 }; const cloth = { color: 0x3a5a7a, roughness: 0.9 };
    const x0 = 30; // just inside the mouth, facing +X
    box(9, 9, 10 * s, x0, y, (63 * s), skin);                          // head
    box(11, 20, 26 * s, x0, y, (44 * s), cloth);                       // torso (shoulders 20 wide in Y)
    box(11, 16, 8 * s, x0, y, (30 * s), cloth);                        // hips
    box(8, 8, 30 * s, x0, y - 5, (15 * s), cloth);                     // legs
    box(8, 8, 30 * s, x0, y + 5, (15 * s), cloth);
    if (H >= 60) { box(7, 22, 7, x0, y - 21, 52, skin); box(7, 22, 7, x0, y + 21, 52, skin); } // T-pose arms
    if ($('c-hitbox').checked) {
        const hb = new THREE.Mesh(new THREE.BoxGeometry(32, 32, H), new THREE.MeshBasicMaterial({ color: 0x2fd0d0, transparent: true, opacity: 0.1, depthWrite: false }));
        hb.position.set(x0, y, H / 2); refs.add(hb);
        const e = new THREE.LineSegments(new THREE.EdgesGeometry(hb.geometry), new THREE.LineBasicMaterial({ color: 0x2fb0b0 })); e.position.copy(hb.position); refs.add(e);
    }
}
function buildRefs() {
    for (const c of [...refs.children]) { refs.remove(c); c.geometry?.dispose(); c.material?.dispose(); }
    if (!$('c-players').checked) return;
    const H = $('c-crouch').checked ? 36 : 72;
    addPlayer(-18, H); addPlayer(18, H); // two side by side to show two-player width
}
for (const id of ['c-players', 'c-hitbox', 'c-crouch']) $(id).addEventListener('input', buildRefs);

// ── first-person walkthrough mode ────────────────────────────────────
// preview-only: no collision against walls, just gravity-free ground-following
const walk = (() => {
    const keys = new Set();
    let yaw = 0, pitch = 0, lastT = 0, savedPos = null, savedTarget = null;
    const EYE = 68, SPEED = 220, SPRINT = 420;
    const downRay = new THREE.Raycaster();
    function onKeyDown(e) { if (e.code === 'Escape') { walk.exit(); return; } keys.add(e.code); }
    function onKeyUp(e) { keys.delete(e.code); }
    function onMouseMove(e) {
        if (document.pointerLockElement !== renderer.domElement) return;
        yaw -= e.movementX * 0.0022;
        pitch = Math.max(-1.5, Math.min(1.5, pitch - e.movementY * 0.0022));
    }
    function onLockChange() { if (document.pointerLockElement !== renderer.domElement && walk.active) walk.exit(); }
    const walk = {
        active: false,
        enter() {
            if (walk.active) return;
            savedPos = camera.position.clone(); savedTarget = controls.target.clone();
            const dir = new THREE.Vector3(); camera.getWorldDirection(dir);
            yaw = Math.atan2(-dir.x, -dir.z); pitch = Math.asin(Math.max(-1, Math.min(1, dir.y)));
            controls.enabled = false;
            walk.active = true; lastT = performance.now();
            $('btn-walk').classList.add('on'); $('walk-hint').style.display = 'block';
            const lockReq = renderer.domElement.requestPointerLock();
            if (lockReq && lockReq.catch) lockReq.catch(() => toast('mouse look unavailable here — WASD still works'));
            window.addEventListener('keydown', onKeyDown);
            window.addEventListener('keyup', onKeyUp);
            window.addEventListener('mousemove', onMouseMove);
            document.addEventListener('pointerlockchange', onLockChange);
        },
        exit() {
            if (!walk.active) return;
            walk.active = false;
            controls.enabled = true;
            $('btn-walk').classList.remove('on'); $('walk-hint').style.display = 'none';
            if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('keyup', onKeyUp);
            window.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('pointerlockchange', onLockChange);
            keys.clear();
            flyTo(savedTarget, savedPos);
        },
        toggle() { walk.active ? walk.exit() : walk.enter(); },
        tick() {
            const now = performance.now(); const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
            let dx = 0, dz = 0;
            if (keys.has('KeyW')) dz -= 1;
            if (keys.has('KeyS')) dz += 1;
            if (keys.has('KeyA')) dx -= 1;
            if (keys.has('KeyD')) dx += 1;
            if (dx || dz) {
                const len = Math.hypot(dx, dz); dx /= len; dz /= len;
                const speed = (keys.has('ShiftLeft') || keys.has('ShiftRight')) ? SPRINT : SPEED;
                const sinY = Math.sin(yaw), cosY = Math.cos(yaw);
                const fwdX = -sinY, fwdZ = -cosY, rightX = cosY, rightZ = -sinY;
                camera.position.x += (fwdX * -dz + rightX * dx) * speed * dt;
                camera.position.z += (fwdZ * -dz + rightZ * dx) * speed * dt;
            }
            downRay.set(new THREE.Vector3(camera.position.x, 4000, camera.position.z), new THREE.Vector3(0, -1, 0));
            const hits = downRay.intersectObjects([...meshes.values()], false);
            camera.position.y = (hits.length ? hits[0].point.y : 0) + EYE;
            const look = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
            controls.target.copy(camera.position).add(look);
        },
    };
    return walk;
})();
$('btn-walk').addEventListener('click', () => walk.toggle());

// ── views ───────────────────────────────────────────────────────────
function bounds() {
    const b = new THREE.Box3();
    for (const m of meshes.values()) if (m.visible) b.expandByObject(m);
    if (b.isEmpty()) b.setFromObject(world);
    return { c: b.getCenter(new THREE.Vector3()), s: b.getSize(new THREE.Vector3()), b };
}
// animate the camera between shots instead of snapping — cancels any in-flight camera tween first
let camTweenTag = null;
function flyTo(targetPos, camPos) {
    if (camTweenTag) { const i = tweens.indexOf(camTweenTag); if (i >= 0) tweens.splice(i, 1); }
    const t0 = controls.target.clone(), p0 = camera.position.clone();
    camTweenTag = tween(420, k => {
        controls.target.lerpVectors(t0, targetPos, k);
        camera.position.lerpVectors(p0, camPos, k);
    }, () => { camTweenTag = null; }, easeOutCubic);
}
function frame() { const { c, s } = bounds(); const r = Math.max(s.x, s.y, s.z, 60); flyTo(c, c.clone().add(new THREE.Vector3(1, 0.7, 1).normalize().multiplyScalar(r * 1.9))); }
function setView(v) {
    const { c, s } = bounds(); const r = Math.max(s.x, s.y, s.z, 60);
    const dirs = { iso: [1, 0.7, 1], front: [0, 0.12, 1.6], side: [1.6, 0.12, 0], top: [0.01, 1, 0.01] };
    const d = new THREE.Vector3(...(dirs[v] || dirs.iso)).normalize();
    flyTo(c, c.clone().add(d.multiplyScalar(r * 1.9)));
}
document.querySelectorAll('#views button[data-v]').forEach(b => b.addEventListener('click', () => setView(b.dataset.v)));
function focusSel() { if (!selected.size) return frame(); const c = [0, 0, 0]; let n = 0; for (const id of selected) { const p = props.find(pp => pp.id === id); if (p) { c[0] += p.pos[0]; c[1] += p.pos[1]; c[2] += p.pos[2]; n++; } } const t = new THREE.Vector3(c[0] / n, c[2] / n, -c[1] / n); const off = camera.position.clone().sub(controls.target); flyTo(t, t.clone().add(off.setLength(220))); }

// ── HUD / toast / help ──────────────────────────────────────────────
let toastT;
function toast(m) { const t = $('toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2400); }
function hud() { $('hud').innerHTML = `tool <b>${tool}</b> · snap <b>${$('c-snapmode').value}</b> · sel <b>${selected.size}</b> · <b>H</b> help`; }

// ── keybinds ────────────────────────────────────────────────────────
const ACTIONS = [
    ['tool_select', 'Select tool', 'q', () => setTool('select')],
    ['tool_move', 'Move tool', 'g', () => selected.size && setTool('translate')],
    ['tool_rotate', 'Rotate tool', 'r', () => selected.size && setTool('rotate')],
    ['constrain_x', 'Constrain X', 'x', () => constrain('x')],
    ['constrain_y', 'Constrain Y', 'y', () => constrain('y')],
    ['constrain_z', 'Constrain Z', 'z', () => constrain('z')],
    ['duplicate', 'Duplicate', 'shift+d', duplicateSel],
    ['copy', 'Copy', 'ctrl+c', copySel],
    ['cut', 'Cut', 'ctrl+x', cutSel],
    ['paste', 'Paste', 'ctrl+v', pasteClip],
    ['delete', 'Delete', 'delete', deleteSel],
    ['group', 'Group', 'ctrl+g', groupSel],
    ['ungroup', 'Ungroup', 'ctrl+shift+g', ungroupSel],
    ['select_all', 'Select all', 'a', () => { selected = new Set(props.map(p => p.id)); refreshSelectionVisual(); }],
    ['deselect', 'Deselect all', 'alt+a', () => selectOnly(null)],
    ['focus', 'Focus selection', 'f', focusSel],
    ['snap_toggle', 'Cycle snap mode', '`', () => { const s = $('c-snapmode'), o = ['grid', 'nearest', 'off']; s.value = o[(o.indexOf(s.value) + 1) % 3]; updateGizmo(); hud(); toast('snap: ' + s.value); }],
    ['undo', 'Undo', 'ctrl+z', undo],
    ['redo', 'Redo', 'ctrl+shift+z', redo],
    ['view_iso', 'View iso', '5', () => setView('iso')],
    ['view_front', 'View front', '1', () => setView('front')],
    ['view_side', 'View side', '3', () => setView('side')],
    ['view_top', 'View top', '7', () => setView('top')],
    ['help', 'Help', 'h', () => $('help').classList.toggle('show')],
];
let binds = {};
function loadBinds() { const saved = JSON.parse(localStorage.getItem('be_binds') || '{}'); binds = {}; for (const [id, , def] of ACTIONS) binds[id] = saved[id] || def; }
function comboFromEvent(e) {
    const parts = []; if (e.ctrlKey) parts.push('ctrl'); if (e.shiftKey) parts.push('shift'); if (e.altKey) parts.push('alt');
    let k = e.key.toLowerCase(); if (k === ' ') k = 'space'; if (k === 'escape') k = 'esc';
    if (!['control', 'shift', 'alt'].includes(k)) parts.push(k);
    return parts.join('+');
}
let rebinding = null;
window.addEventListener('keydown', (e) => {
    if (walk.active) return; // WASD etc. belong to walk mode while it's active
    const tag = (e.target.tagName || '').toLowerCase();
    if (rebinding) { e.preventDefault(); if (e.key !== 'Escape') { binds[rebinding] = comboFromEvent(e); localStorage.setItem('be_binds', JSON.stringify(binds)); } rebinding = null; renderKeys(); return; }
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    const combo = comboFromEvent(e);
    for (const [id, , , fn] of ACTIONS) if (binds[id] === combo) { e.preventDefault(); fn(); return; }
});
function constrain(axis) {
    if (tool === 'select') return;
    const cur = gizmo['show' + axis.toUpperCase()];
    // if only this axis shown, reset all; else isolate this axis
    const only = gizmo.showX === (axis === 'x') && gizmo.showY === (axis === 'y') && gizmo.showZ === (axis === 'z');
    gizmo.showX = only ? true : axis === 'x'; gizmo.showY = only ? true : axis === 'y'; gizmo.showZ = only ? true : axis === 'z';
    toast(only ? 'axes: all' : 'constrain ' + axis.toUpperCase());
}
function renderKeys() {
    const el = $('keylist'); el.innerHTML = '';
    for (const [id, label] of ACTIONS) {
        const d = document.createElement('div'); d.className = 'kb';
        const k = document.createElement('span'); k.className = 'k' + (rebinding === id ? ' editing' : ''); k.textContent = rebinding === id ? 'press…' : binds[id];
        k.onclick = () => { rebinding = id; renderKeys(); };
        d.innerHTML = `<span>${label}</span>`; d.appendChild(k); el.appendChild(d);
    }
    $('helptable').innerHTML = ACTIONS.map(([id, label]) => `<tr><td>${binds[id]}</td><td>${label}</td></tr>`).join('') +
        `<tr><td>Left-drag</td><td>Orbit</td></tr><tr><td>Right-drag</td><td>Pan</td></tr><tr><td>Wheel</td><td>Zoom</td></tr><tr><td>Left-click</td><td>Select (Shift add, Ctrl group)</td></tr>`;
}

// ── UI wiring ───────────────────────────────────────────────────────
document.querySelectorAll('#tabs .tab').forEach(t => t.addEventListener('click', () => {
    document.querySelectorAll('#tabs .tab').forEach(x => x.classList.toggle('active', x === t));
    document.querySelectorAll('.pane').forEach(p => p.classList.toggle('active', p.id === 'pane-' + t.dataset.pane));
}));
document.querySelectorAll('#toolseg button').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
$('c-snapmode').addEventListener('input', () => { updateGizmo(); hud(); });
$('c-local').addEventListener('input', updateGizmo);
$('b-dup').addEventListener('click', duplicateSel);
$('b-del').addEventListener('click', deleteSel);
$('b-group').addEventListener('click', groupSel);
$('b-ungroup').addEventListener('click', ungroupSel);
$('b-resetkeys').addEventListener('click', () => { localStorage.removeItem('be_binds'); loadBinds(); renderKeys(); });
$('help-close').addEventListener('click', () => $('help').classList.remove('show'));
$('btn-generate').addEventListener('click', generate);
$('btn-ai').addEventListener('click', aiGenerate);
for (const id of ['c-width', 'c-height', 'c-length', 'c-doors', 'c-holes', 'c-solo']) $(id).addEventListener('input', genLabels);
$('c-hideroof').addEventListener('input', () => { for (const p of props) { const m = meshes.get(p.id); if (m && p.role === 'ceiling') m.visible = !$('c-hideroof').checked; } });
function syncGenSwatches() { setSwatch('wallmat-prev', $('c-wallmat').value || null); setSwatch('doormat-prev', $('c-doormat').value || null); }
$('c-wallmat').addEventListener('input', syncGenSwatches);
$('c-doormat').addEventListener('input', syncGenSwatches);

// selection prop editors
$('s-color').addEventListener('input', () => editOne(p => { p.color = hexToRgb($('s-color').value); }));
$('s-mat').addEventListener('input', () => { setSwatch('s-matprev', $('s-mat').value || null); editOne(p => { p.material = $('s-mat').value || null; }); });
$('s-alpha').addEventListener('input', () => { $('s-alphaval').textContent = $('s-alpha').value + '%'; editOne(p => { p.alpha = Math.round(+$('s-alpha').value / 100 * 255); }); });
$('s-role').addEventListener('input', () => editOne(p => { p.role = $('s-role').value; }));
$('s-skin').addEventListener('input', () => editOne(p => { p.skin = +$('s-skin').value || 0; }));
$('s-e2code').addEventListener('input', () => {
    if (selected.size !== 1) return; const p = props.find(pp => pp.id === [...selected][0]); if (!p) return;
    p.code = $('s-e2code').value; scheduleAutosave();
});
$('btn-copy-e2').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('s-e2code').value); toast('E2 code copied'); }
    catch { toast('could not copy — select the text manually'); }
});
for (const ax of ['x', 'y', 'z']) $('s-p' + ax).addEventListener('change', () => editOne(p => { p.pos[{ x: 0, y: 1, z: 2 }[ax]] = +$('s-p' + ax).value; }));
for (const [i, k] of [['p', 0], ['y', 1], ['r', 2]]) $('s-a' + i).addEventListener('change', () => editOne(p => { p.angle[k] = +$('s-a' + i).value; }));
function editOne(fn) {
    if (selected.size !== 1) return; const p = props.find(pp => pp.id === [...selected][0]); if (!p) return;
    pushHistory(); fn(p); disposeMesh(p.id); buildMesh(p); refreshSelectionVisual();
}

// library — plates (local catalog), all game props (server search), materials
let libMode = 'plates', libTimer = null;

// fallback thumbnail: isometric sketch of the model's hull box
const boxThumbCache = new Map();
function boxThumbURL(model) {
    if (boxThumbCache.has(model)) return boxThumbCache.get(model);
    const i = infoFor(model), m = Math.max(i.w, i.l, i.t);
    const w = i.w / m, l = i.l / m, t = i.t / m;
    const cv = document.createElement('canvas'); cv.width = cv.height = 64;
    const ctx = cv.getContext('2d');
    const s = 30, ox = 32, oy = 36 + t * s * 0.55;
    const px = (x, y, z) => [ox + (x - y) * 0.866 * s, oy + (x + y) * 0.5 * s * 0.9 - z * s * 1.1];
    const face = (pts, fill) => { ctx.beginPath(); ctx.moveTo(...px(...pts[0])); for (const p of pts.slice(1)) ctx.lineTo(...px(...p)); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); ctx.strokeStyle = '#8f8c85'; ctx.lineWidth = 0.7; ctx.stroke(); };
    const cx = w / 2, cy = l / 2; // center around origin for the projection
    const P = (x, y, z) => [x - cx, y - cy, z];
    face([P(0, 0, t), P(w, 0, t), P(w, l, t), P(0, l, t)], '#dbd8d2'); // top
    face([P(0, 0, 0), P(w, 0, 0), P(w, 0, t), P(0, 0, t)], '#c6c3bc'); // front
    face([P(w, 0, 0), P(w, l, 0), P(w, l, t), P(w, 0, t)], '#b0ada6'); // side
    const url = cv.toDataURL();
    boxThumbCache.set(model, url);
    return url;
}

// favourites (persisted)
let favs = (() => { try { const f = JSON.parse(localStorage.getItem('be_favs')); if (f && Array.isArray(f.models) && Array.isArray(f.materials)) return f; } catch { } return { models: [], materials: [] }; })();
function isFav(kind, key) { return favs[kind].includes(key); }
function toggleFav(kind, key) {
    const i = favs[kind].indexOf(key);
    if (i >= 0) favs[kind].splice(i, 1); else favs[kind].push(key);
    localStorage.setItem('be_favs', JSON.stringify(favs));
}

function libRow(el, { title, label, thumb, mat, fav, onclick }) {
    const b = document.createElement('button'); b.title = title;
    const img = document.createElement('img');
    img.className = 'thumb' + (mat ? ' mat' : ''); img.alt = '';
    img.src = thumb;
    img.onerror = mat
        ? () => { img.style.visibility = 'hidden'; }
        : () => { img.onerror = null; img.src = boxThumbURL(title); };
    const span = document.createElement('span'); span.textContent = label;
    b.append(img, span);
    if (fav) {
        const star = document.createElement('i');
        const paint = () => { const on = isFav(fav.kind, fav.key); star.className = 'star' + (on ? ' on' : ''); star.textContent = on ? '★' : '☆'; };
        paint();
        star.onclick = (e) => { e.stopPropagation(); toggleFav(fav.kind, fav.key); paint(); if (libMode === 'favs') renderLib($('libsearch').value); };
        b.appendChild(star);
    }
    b.onclick = onclick;
    el.appendChild(b);
}
const modelRow = (el, model, label) => libRow(el, {
    title: model, label,
    thumb: '/api/gmod/spawnicon?model=' + encodeURIComponent(model),
    fav: { kind: 'models', key: model },
    onclick: () => mountProp(model),
});

function applyMaterial(name) {
    if (!selected.size) return toast('select a prop first, then click a material');
    pushHistory();
    for (const id of selected) { const p = props.find(pp => pp.id === id); if (p) { p.material = name; disposeMesh(p.id); buildMesh(p); } }
    refreshSelectionVisual(); toast('applied ' + name.split('/').pop());
}

function renderLibPlates(f) {
    const el = $('liblist'); el.innerHTML = '';
    const items = Object.values(modelInfo).filter(i => i.cat !== 'prop' && i.name.includes(f)).slice(0, 200);
    for (const i of items) modelRow(el, i.model, `${i.name}  ${i.w.toFixed(0)}×${i.l.toFixed(0)}`);
}
const LIB_CATEGORIES = {
    furniture: ['chair', 'couch', 'table', 'bed', 'sofa', 'shelf', 'cabinet', 'dresser', 'furniture'],
    light: ['lamp', 'light', 'chandelier', 'candle'],
    computer: ['computer', 'monitor', 'keyboard', 'tv', 'radio', 'phone', 'console'],
    crate: ['crate', 'box', 'locker', 'barrel', 'container', 'cabinet'],
    plant: ['plant', 'tree', 'flower', 'rock', 'pottery', 'vase'],
};
let libCategory = '';
async function fetchModels(q) {
    try { return (await (await fetch('/api/models?q=' + encodeURIComponent(q) + '&limit=200')).json()).models || []; }
    catch { return null; }
}
async function renderLibProps(f) {
    const el = $('liblist');
    let models;
    if (libCategory) {
        el.innerHTML = '<div class="hint" style="padding:6px">searching…</div>';
        const sets = await Promise.all(LIB_CATEGORIES[libCategory].map(fetchModels));
        if (sets.some(s => s === null)) { el.innerHTML = '<div class="hint" style="padding:6px">search failed</div>'; return; }
        const merged = [...new Set(sets.flat())].sort();
        models = f ? merged.filter(m => m.toLowerCase().includes(f)) : merged;
    } else {
        if (f.length < 2) { el.innerHTML = '<div class="hint" style="padding:6px">type 2+ letters to search game props…</div>'; return; }
        el.innerHTML = '<div class="hint" style="padding:6px">searching…</div>';
        models = await fetchModels(f);
        if (models === null) { el.innerHTML = '<div class="hint" style="padding:6px">search failed</div>'; return; }
    }
    el.innerHTML = '';
    if (!models.length) return void (el.innerHTML = '<div class="hint" style="padding:6px">no props found</div>');
    for (const m of models.slice(0, 200)) modelRow(el, m, m.replace('models/', '').replace('.mdl', ''));
}
function renderLibMaterials(f) {
    const el = $('liblist'); el.innerHTML = '';
    if (!materials.length) { el.innerHTML = '<div class="hint" style="padding:6px">GMod not mounted — no materials</div>'; return; }
    const items = materials.filter(m => m.name.toLowerCase().includes(f)).slice(0, 150);
    if (!items.length) { el.innerHTML = '<div class="hint" style="padding:6px">no materials match</div>'; return; }
    for (const m of items) libRow(el, {
        title: m.name, label: m.name.split('/').pop(),
        thumb: thumbURL(m.name), mat: true,
        fav: { kind: 'materials', key: m.name },
        onclick: () => applyMaterial(m.name),
    });
}
function renderLibFavs(f) {
    const el = $('liblist'); el.innerHTML = '';
    const models = favs.models.filter(m => m.toLowerCase().includes(f));
    const mats = favs.materials.filter(m => m.toLowerCase().includes(f));
    if (!models.length && !mats.length) { el.innerHTML = '<div class="hint" style="padding:6px">no favourites yet — click ☆ on any prop or material</div>'; return; }
    for (const m of models) modelRow(el, m, m.replace('models/', '').replace('.mdl', ''));
    for (const m of mats) libRow(el, {
        title: m, label: m.split('/').pop(),
        thumb: thumbURL(m), mat: true,
        fav: { kind: 'materials', key: m },
        onclick: () => applyMaterial(m),
    });
}
function renderLib(filter = '') {
    const f = (filter || '').toLowerCase();
    if (libMode === 'plates') renderLibPlates(f);
    else if (libMode === 'materials') renderLibMaterials(f);
    else if (libMode === 'favs') renderLibFavs(f);
    else { clearTimeout(libTimer); libTimer = setTimeout(() => renderLibProps(f), 250); }
}
$('libsearch').addEventListener('input', () => renderLib($('libsearch').value));
document.querySelectorAll('#libseg button').forEach(b => b.addEventListener('click', () => {
    libMode = b.dataset.lib;
    document.querySelectorAll('#libseg button').forEach(x => x.classList.toggle('on', x === b));
    $('libcats').style.display = libMode === 'props' ? 'flex' : 'none';
    $('libsearch').placeholder = { plates: 'search plates…', props: 'search all game props… (or pick a category)', materials: 'search materials…', favs: 'search favourites…' }[libMode];
    $('libhint').textContent = {
        materials: 'Click a material to apply it to the selected props.',
        favs: 'Props mount at the view centre; materials apply to the selection.',
    }[libMode] || 'Click to add at the view centre; it spawns selected. ☆ saves a favourite.';
    $('libsearch').value = ''; renderLib('');
}));
document.querySelectorAll('#libcats button').forEach(b => b.addEventListener('click', () => {
    libCategory = b.dataset.cat;
    document.querySelectorAll('#libcats button').forEach(x => x.classList.toggle('on', x === b));
    renderLib($('libsearch').value);
}));

// ── quick add: curated, verified real props for fast interior decorating ──
const QUICK_ADD_ITEMS = [
    { label: 'Chair', ic: 'Ch', model: 'models/nova/chair_plastic01.mdl' },
    { label: 'Couch', ic: 'Co', model: 'models/props_c17/furniturecouch001a.mdl' },
    { label: 'Shelf', ic: 'Sh', model: 'models/props_c17/furnitureshelf001b.mdl' },
    { label: 'Fridge', ic: 'Fr', model: 'models/props_c17/furniturefridge001a.mdl' },
    { label: 'Sink', ic: 'Sk', model: 'models/props_interiors/sinkkitchen01a.mdl' },
    { label: 'Cabinet', ic: 'Cb', model: 'models/props_interiors/furniture_cabinetdrawer01a.mdl' },
    { label: 'Cupboard', ic: 'Cu', model: 'models/props_c17/furniturecupboard001a.mdl' },
    { label: 'Computer', ic: 'PC', model: 'models/props_c17/computer01_keyboard.mdl' },
    { label: 'Monitor', ic: 'Mn', model: 'models/props_combine/combine_intmonitor001.mdl' },
    { label: 'Lamp', ic: 'Lp', model: 'models/maxofs2d/lamp_projector.mdl' },
    { label: 'Clock', ic: 'Cl', model: 'models/props_trainstation/clock01.mdl' },
    { label: 'Crate', ic: 'Cr', model: 'models/props_junk/wood_crate002a.mdl' },
];
function renderQuickAdd() {
    const el = $('quickadd'); el.innerHTML = '';
    for (const it of QUICK_ADD_ITEMS) {
        const b = document.createElement('button'); b.title = it.model;
        b.innerHTML = `<span class="qi">${it.ic}</span><span>${it.label}</span>`;
        b.onclick = () => mountProp(it.model);
        el.appendChild(b);
    }
}

// ── E2 chip spawning ────────────────────────────────────────────────
const E2_STARTER = `@name New Chip
@inputs
@outputs
@persist
@trigger none
@strict

# claude skill made by ax0rz0

if (first() | duped()) {
    # one-time setup goes here
}
`;
$('btn-spawn-e2').addEventListener('click', () => {
    mountProp('models/beacon/wire_expression2.mdl', { role: 'e2chip', class: 'gmod_wire_expression2', code: E2_STARTER });
});

// ── guided tour ─────────────────────────────────────────────────────
const TOUR_STEPS = [
    { title: 'Welcome to Base Entry Studio', body: 'This designs rule-compliant GMod DarkRP base entrances and full interiors, then exports straight to Advanced Duplicator 2 — no game needed while you build.' },
    { title: 'Generate', body: 'Start on the GENERATE tab: set dimensions, doors, shooting holes, and pick a STYLE preset (or your own colour/material/finish). Click "Generate entry" to build it.' },
    { title: 'Edit & decorate', body: 'Switch to EDIT to mount plates, any GMod prop, or the QUICK ADD interior palette. Drag the gizmo to move/rotate, and use the material library to re-skin anything you select.' },
    { title: 'Wiremod & walkthrough', body: 'Spawn an Expression 2 chip from the WIREMOD card and write its code right in the Properties panel. Hit the WALK button top-right to step inside your base first-person — WASD + mouse look.' },
    { title: 'Export', body: 'When it looks right, name it and hit "Export to GMod (AD2)" at the bottom — it saves straight into your GMod install, or downloads the .txt if GMod isn\'t on this machine.' },
];
let tourStep = 0;
function renderTourStep() {
    const s = TOUR_STEPS[tourStep];
    $('tour-title').textContent = s.title;
    $('tour-body').textContent = s.body;
    $('tour-step').textContent = `${tourStep + 1} / ${TOUR_STEPS.length}`;
    $('tour-next').textContent = tourStep === TOUR_STEPS.length - 1 ? 'Done' : 'Next';
}
function startTour() { tourStep = 0; renderTourStep(); $('tour').classList.add('show'); }
function endTour() { $('tour').classList.remove('show'); localStorage.setItem('be_tour_seen', '1'); }
$('tour-next').addEventListener('click', () => { if (tourStep >= TOUR_STEPS.length - 1) return endTour(); tourStep++; renderTourStep(); });
$('tour-skip').addEventListener('click', endTour);
$('btn-tour').addEventListener('click', startTour);

// import an AdvDupe2 dupe file into the editor
$('btn-import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async () => {
    const f = $('import-file').files[0]; if (!f) return; $('import-file').value = '';
    toast('importing…');
    const b64 = await new Promise(r => { const rd = new FileReader(); rd.onload = () => r(rd.result); rd.readAsDataURL(f); });
    let out;
    try { out = await (await fetch('/api/import/ad2', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ base64: b64 }) })).json(); }
    catch (e) { return toast('import failed: ' + e.message); }
    if (out.error) return toast('import failed: ' + out.error);
    pushHistory();
    props = []; groups = []; selected = new Set();
    for (const e of out.entities) {
        if (e.hull) modelInfo[e.model] = { model: e.model, name: e.model.split('/').pop().replace('.mdl', ''), w: e.hull.w, l: e.hull.l, t: e.hull.t, center: e.hull.center, cat: 'prop' };
        const info = infoFor(e.model);
        const off = rotVec(e.angle[0], e.angle[1], e.angle[2], info.center || [0, 0, 0]);
        props.push({ id: nextId++, model: e.model, pos: [e.pos[0] + off[0], e.pos[1] + off[1], e.pos[2] + off[2]], angle: e.angle.map(v => +v), color: e.color.map(c => Math.max(0, Math.min(255, Math.round(c)))), alpha: e.alpha ?? 255, material: null, role: 'detail', group: null });
    }
    setBuildName((f.name || 'import').replace(/\.txt$/i, ''));
    rebuildAll(); renderGroups(); frame();
    toast(`imported ${props.length} props from ${f.name}`);
});

// ── loop / resize ───────────────────────────────────────────────────
function resize() { const w = stage.clientWidth || 800, h = stage.clientHeight || 600; renderer.setSize(w, h, true); camera.aspect = w / h; camera.updateProjectionMatrix(); }
new ResizeObserver(resize).observe(stage); window.addEventListener('resize', resize); resize();
for (const t of [0, 60, 200, 600]) setTimeout(resize, t);
let running = true;
function loop(now) { requestAnimationFrame(loop); updateTweens(now || performance.now()); if (walk.active) walk.tick(); controls.update(); if (running) renderer.render(scene, camera); }
requestAnimationFrame(loop);
window.__be = { pause() { running = false; renderer.render(scene, camera); }, resume() { running = true; }, renderer, camera, scene, world, resize, setRoleVisible(role, vis) { for (const p of props) if (p.role === role) { const m = meshes.get(p.id); if (m) m.visible = vis; } } };

// ── boot ────────────────────────────────────────────────────────────
async function boot() {
    catalog = await (await fetch('/plate-catalog.json')).json();
    for (const cat of ['plates', 'blocks', 'holes', 'tris']) for (const [name, p] of Object.entries(catalog[cat] || {})) modelInfo[p.model] = { model: p.model, name, w: p.w, l: p.l, t: p.t, center: p.center || [0, 0, 0], cat };
    try {
        const g = await (await fetch('/api/gmod/status')).json();
        $('gmodline').textContent = g.mounted ? `GMod: ${g.materials} materials` : 'GMod not mounted';
        if (g.mounted) {
            materials = (await (await fetch('/api/gmod/materials')).json()).materials;
            for (const sel of [$('c-wallmat'), $('c-doormat')]) for (const m of materials) { const o = document.createElement('option'); o.value = m.name; o.textContent = m.name; sel.appendChild(o); }
            const dl = $('matlist'); for (const m of materials) { const o = document.createElement('option'); o.value = m.name; dl.appendChild(o); }
            syncGenSwatches();
        }
    } catch { $('gmodline').textContent = 'GMod status unavailable'; }
    try {
        const ai = await (await fetch('/api/ai/status')).json();
        if (localStorage.getItem('be_key') || ai.hasKey) $('ai-key').placeholder = ai.hasKey ? 'using server key' : 'key saved (paste to replace)';
        $('ai-status').textContent = `Describe an entry and let ${ai.model} design it (fills the settings below).`;
    } catch { /* offline */ }
    $('theme-toggle').addEventListener('click', () => applyTheme(!document.body.classList.contains('dark')));
    if (localStorage.getItem('be_theme') === 'dark') applyTheme(true);
    loadBinds(); renderKeys(); renderLib(); renderGroups(); renderQuickAdd();
    $('exportname').value = buildName;
    if (!tryRestoreAutosave()) generate();
    undoStack = []; redoStack = [];
    setView('iso'); hud();
    if (!localStorage.getItem('be_tour_seen')) startTour();
}
boot();
