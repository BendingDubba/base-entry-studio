const { ipcRenderer } = require('electron');
const THREE = require('three');
const path = require('path');
const { parseVTF } = require('./vtfparser');

// Model cache and loader
const modelCache = new Map();
const loadingModels = new Map();
const textureCache = new Map();
const materialCache = new Map();

// ============================================
// STATE
// ============================================
let dupeData = {
    name: 'Untitled Dupe',
    description: '',
    entities: [],
    constraints: []
};

let selectedEntityIndex = -1;
let transformMode = 'translate';
let undoStack = [];
let redoStack = [];
const MAX_UNDO = 50;

// Three.js
let scene, camera, renderer;
let entityMeshes = [];
let constraintLines = [];
let gridHelper, axesHelper;
let raycaster, mouse;

// Grid
let gridSnap = 16;
let snapEnabled = true;

// GMod
let gmodPath = localStorage.getItem('gmodPath') || '';
let load3DModels = localStorage.getItem('load3DModels') !== 'false';
let gmodModelList = [];
let modelServerRunning = false;
let modelServerPort = 8847;

// ============================================
// PROP SIZES
// ============================================
const propSizes = {
    'default': { x: 30, y: 30, z: 30 },
    'oildrum': { x: 28, y: 28, z: 44 },
    'bluebarrel': { x: 28, y: 28, z: 44 },
    'wood_crate001': { x: 32, y: 32, z: 32 },
    'wood_crate002': { x: 48, y: 48, z: 48 },
    'cardboard_box': { x: 24, y: 24, z: 24 },
    'furniturecouch': { x: 96, y: 40, z: 36 },
    'furnituretable': { x: 64, y: 64, z: 32 },
    'furniturechair': { x: 24, y: 24, z: 48 },
    'plate1x1': { x: 48, y: 48, z: 2 },
    'plate2x2': { x: 96, y: 96, z: 2 },
    'plate4x4': { x: 192, y: 192, z: 2 },
    'cube1x1x1': { x: 48, y: 48, z: 48 },
    'cube2x2x2': { x: 96, y: 96, z: 96 },
    'sphere1x1': { x: 48, y: 48, z: 48 },
    'sphere2x2': { x: 96, y: 96, z: 96 },
    'spur9': { x: 18, y: 6, z: 18 },
    'spur12': { x: 24, y: 6, z: 24 },
    'spur24': { x: 48, y: 6, z: 48 },
    'trafficcone': { x: 16, y: 16, z: 28 },
};

function getPropSize(model) {
    const m = model.toLowerCase();
    for (const [key, size] of Object.entries(propSizes)) {
        if (m.includes(key)) return size;
    }
    return propSizes['default'];
}

// ============================================
// CONSTRAINT TYPES
// ============================================
const constraintTypes = [
    { type: 'Weld', color: 0x00ff00, data: { forcelimit: 0 } },
    { type: 'Axis', color: 0xffff00, data: { forcelimit: 0, friction: 0 } },
    { type: 'Rope', color: 0x8b4513, data: { length: 100, width: 1 } },
    { type: 'Elastic', color: 0xff00ff, data: { constant: 1000, damping: 1 } },
    { type: 'Hydraulic', color: 0x0088ff, data: { constant: 1000, damping: 1 } },
    { type: 'NoCollide', color: 0x888888, data: {} },
    { type: 'AdvBallsocket', color: 0x00ffff, data: { forcelimit: 0 } },
];

let currentConstraintType = 'Weld';
let constraintMode = false;
let constraintFirstEntity = -1;

// ============================================
// THREE.JS INIT
// ============================================
function initThree() {
    const canvas = document.getElementById('viewport');
    const container = document.getElementById('viewport-container');
    
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x1a1a2e);
    
    camera = new THREE.PerspectiveCamera(60, container.clientWidth / container.clientHeight, 0.1, 10000);
    camera.position.set(200, 150, 200);
    camera.lookAt(0, 0, 0);
    
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.setPixelRatio(window.devicePixelRatio);
    
    scene.add(new THREE.AmbientLight(0xffffff, 0.6));
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(100, 200, 100);
    scene.add(dirLight);
    
    gridHelper = new THREE.GridHelper(2048, 128, 0x0f3460, 0x0a2040);
    scene.add(gridHelper);
    
    axesHelper = new THREE.AxesHelper(100);
    scene.add(axesHelper);
    
    raycaster = new THREE.Raycaster();
    mouse = new THREE.Vector2();
    
    initControls();
    window.addEventListener('resize', onWindowResize);
    animate();
}

// ============================================
// ORBIT CONTROLS
// ============================================
let isOrbiting = false;
let isPanning = false;
let isDraggingEntity = false;
let dragPlane = new THREE.Plane();
let dragOffset = new THREE.Vector3();
let orbitStart = { x: 0, y: 0 };
let spherical = { theta: Math.PI / 4, phi: Math.PI / 3, radius: 350 };
let panStart = new THREE.Vector2();
let target = new THREE.Vector3(0, 0, 0);

function initControls() {
    const canvas = document.getElementById('viewport');
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('mousemove', onMouseMove);
    canvas.addEventListener('mouseup', onMouseUp);
    canvas.addEventListener('wheel', onMouseWheel);
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    document.addEventListener('keydown', onKeyDown);
    updateCameraPosition();
}

function onMouseDown(e) {
    const canvas = document.getElementById('viewport');
    const rect = canvas.getBoundingClientRect();
    mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    
    if (e.button === 0) {
        raycaster.setFromCamera(mouse, camera);
        const intersects = raycaster.intersectObjects(entityMeshes);
        
        if (intersects.length > 0) {
            const index = entityMeshes.indexOf(intersects[0].object);
            if (constraintMode && constraintFirstEntity >= 0 && index !== constraintFirstEntity) {
                createConstraint(constraintFirstEntity, index);
                constraintMode = false;
                constraintFirstEntity = -1;
                updateStatusBar('');
            } else if (constraintMode) {
                constraintFirstEntity = index;
                selectEntity(index);
                updateStatusBar(`Select second entity for ${currentConstraintType}...`);
            } else {
                selectEntity(index);
                
                // Start dragging the entity
                isDraggingEntity = true;
                saveState();
                
                // Create a horizontal plane at the entity's height for dragging
                const mesh = entityMeshes[index];
                dragPlane.setFromNormalAndCoplanarPoint(
                    new THREE.Vector3(0, 1, 0),
                    mesh.position
                );
                
                // Calculate offset from click point to entity center
                const intersection = new THREE.Vector3();
                raycaster.ray.intersectPlane(dragPlane, intersection);
                dragOffset.subVectors(mesh.position, intersection);
            }
        } else {
            constraintMode = false;
            constraintFirstEntity = -1;
            updateStatusBar('');
            selectEntity(-1);
        }
    } else if (e.button === 2) {
        isOrbiting = true;
        orbitStart = { x: e.clientX, y: e.clientY };
    } else if (e.button === 1) {
        isPanning = true;
        panStart.set(e.clientX, e.clientY);
    }
}

function onMouseMove(e) {
    const canvas = document.getElementById('viewport');
    const rect = canvas.getBoundingClientRect();
    mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    
    if (isDraggingEntity && selectedEntityIndex >= 0) {
        raycaster.setFromCamera(mouse, camera);
        const intersection = new THREE.Vector3();
        
        if (raycaster.ray.intersectPlane(dragPlane, intersection)) {
            // Apply offset and snap if enabled
            let newX = intersection.x + dragOffset.x;
            let newY = intersection.y + dragOffset.y;
            let newZ = intersection.z + dragOffset.z;
            
            if (snapEnabled) {
                newX = Math.round(newX / gridSnap) * gridSnap;
                newY = Math.round(newY / gridSnap) * gridSnap;
                newZ = Math.round(newZ / gridSnap) * gridSnap;
            }
            
            // Update entity data (remember Y and Z are swapped between Three.js and Source)
            const entity = dupeData.entities[selectedEntityIndex];
            entity.position.x = newX;
            entity.position.y = newZ; // Three.js Z -> Source Y
            entity.position.z = newY; // Three.js Y -> Source Z
            
            // Update mesh position
            const mesh = entityMeshes[selectedEntityIndex];
            mesh.position.set(newX, newY, newZ);
            
            // Update constraint lines
            updateConstraintLines();
            updatePropertiesPanel();
        }
    }
    
    if (isOrbiting) {
        spherical.theta -= (e.clientX - orbitStart.x) * 0.01;
        spherical.phi = Math.max(0.1, Math.min(Math.PI - 0.1, spherical.phi + (e.clientY - orbitStart.y) * 0.01));
        orbitStart = { x: e.clientX, y: e.clientY };
        updateCameraPosition();
    }
    if (isPanning) {
        const panSpeed = spherical.radius * 0.002;
        const right = new THREE.Vector3();
        right.crossVectors(camera.getWorldDirection(new THREE.Vector3()), new THREE.Vector3(0, 1, 0)).normalize();
        target.addScaledVector(right, -(e.clientX - panStart.x) * panSpeed);
        target.y += (e.clientY - panStart.y) * panSpeed;
        panStart.set(e.clientX, e.clientY);
        updateCameraPosition();
    }
}

function onMouseUp() { 
    isDraggingEntity = false;
    isOrbiting = false; 
    isPanning = false; 
}

function onMouseWheel(e) {
    spherical.radius *= e.deltaY > 0 ? 1.1 : 0.9;
    spherical.radius = Math.max(50, Math.min(2000, spherical.radius));
    updateCameraPosition();
}

function updateCameraPosition() {
    camera.position.x = target.x + spherical.radius * Math.sin(spherical.phi) * Math.cos(spherical.theta);
    camera.position.y = target.y + spherical.radius * Math.cos(spherical.phi);
    camera.position.z = target.z + spherical.radius * Math.sin(spherical.phi) * Math.sin(spherical.theta);
    camera.lookAt(target);
}

function onKeyDown(e) {
    if (e.target.tagName === 'INPUT') return;
    
    if (e.ctrlKey && e.key.toLowerCase() === 'z') { undo(); return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'y') { redo(); return; }
    
    switch(e.key.toLowerCase()) {
        case 'g': setTransformMode('translate'); break;
        case 'r': setTransformMode('rotate'); break;
        case 'delete': case 'x': if (!e.ctrlKey) deleteSelected(); break;
        case 'd': if (e.shiftKey) duplicateSelected(); break;
        case 'escape': constraintMode = false; constraintFirstEntity = -1; updateStatusBar(''); break;
        case 'arrowup': if (selectedEntityIndex >= 0) nudgeSelected(0, gridSnap, 0); e.preventDefault(); break;
        case 'arrowdown': if (selectedEntityIndex >= 0) nudgeSelected(0, -gridSnap, 0); e.preventDefault(); break;
        case 'arrowleft': if (selectedEntityIndex >= 0) nudgeSelected(-gridSnap, 0, 0); e.preventDefault(); break;
        case 'arrowright': if (selectedEntityIndex >= 0) nudgeSelected(gridSnap, 0, 0); e.preventDefault(); break;
        case 'pageup': if (selectedEntityIndex >= 0) nudgeSelected(0, 0, gridSnap); e.preventDefault(); break;
        case 'pagedown': if (selectedEntityIndex >= 0) nudgeSelected(0, 0, -gridSnap); e.preventDefault(); break;
    }
}

function nudgeSelected(dx, dy, dz) {
    saveState();
    const ent = dupeData.entities[selectedEntityIndex];
    ent.position.x += dx;
    ent.position.y += dy;
    ent.position.z += dz;
    updateEntityMesh(selectedEntityIndex);
    updatePropertiesPanel();
    updateConstraintLines();
}

function onWindowResize() {
    const container = document.getElementById('viewport-container');
    camera.aspect = container.clientWidth / container.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(container.clientWidth, container.clientHeight);
}

function animate() {
    requestAnimationFrame(animate);
    renderer.render(scene, camera);
}

// ============================================
// UNDO/REDO
// ============================================
function saveState() {
    undoStack.push(JSON.stringify(dupeData));
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack = [];
}

function undo() {
    if (undoStack.length === 0) return;
    redoStack.push(JSON.stringify(dupeData));
    loadState(JSON.parse(undoStack.pop()));
}

function redo() {
    if (redoStack.length === 0) return;
    undoStack.push(JSON.stringify(dupeData));
    loadState(JSON.parse(redoStack.pop()));
}

function loadState(state) {
    entityMeshes.forEach(m => scene.remove(m));
    entityMeshes = [];
    constraintLines.forEach(l => scene.remove(l));
    constraintLines = [];
    
    dupeData = state;
    dupeData.entities.forEach((ent, idx) => createEntityMesh(ent, idx));
    
    selectedEntityIndex = -1;
    updateEntityList();
    updatePropertiesPanel();
    updateConstraintsList();
    updateConstraintLines();
}

// ============================================
// ENTITY MANAGEMENT
// ============================================
function addEntity(model = 'models/props_c17/oildrum001.mdl') {
    saveState();
    const entity = {
        class: 'prop_physics',
        model: model,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        skin: 0,
        frozen: true,
        collisionGroup: 0
    };
    dupeData.entities.push(entity);
    createEntityMesh(entity, dupeData.entities.length - 1);
    updateEntityList();
    selectEntity(dupeData.entities.length - 1);
}

function createEntityMesh(entity, index) {
    // Create placeholder first
    const size = getPropSize(entity.model);
    const geometry = new THREE.BoxGeometry(size.x, size.z, size.y);
    
    let color = 0x4a90d9;
    if (entity.class === 'gmod_wire_expression2') color = 0xe94560;
    else if (entity.class.includes('wire')) color = 0xffcc00;
    
    const material = new THREE.MeshPhongMaterial({ color, transparent: true, opacity: 0.85 });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(entity.position.x, entity.position.z, entity.position.y);
    mesh.rotation.set(
        THREE.MathUtils.degToRad(entity.rotation.x),
        THREE.MathUtils.degToRad(entity.rotation.z),
        THREE.MathUtils.degToRad(entity.rotation.y)
    );
    
    const wireframe = new THREE.LineSegments(
        new THREE.EdgesGeometry(geometry),
        new THREE.LineBasicMaterial({ color: 0x88ccff })
    );
    mesh.add(wireframe);
    
    scene.add(mesh);
    entityMeshes[index] = mesh;
    
    // Try to load actual model if server is running
    if (modelServerRunning && load3DModels) {
        loadModelForEntity(entity.model, index);
    }
}

async function loadModelForEntity(modelPath, entityIndex) {
    console.log('loadModelForEntity called:', modelPath, 'for entity', entityIndex);
    
    // Check cache first
    if (modelCache.has(modelPath)) {
        console.log('Using cached model for:', modelPath);
        const cachedGeometry = modelCache.get(modelPath);
        replaceEntityWithModel(entityIndex, cachedGeometry);
        return;
    }
    
    // Check if already loading
    if (loadingModels.has(modelPath)) {
        console.log('Model already loading, queueing entity:', entityIndex);
        loadingModels.get(modelPath).push(entityIndex);
        return;
    }
    
    loadingModels.set(modelPath, [entityIndex]);
    
    try {
        console.log('Starting to load model:', modelPath);
        const geometry = await loadSourceModel(modelPath);
        if (geometry) {
            console.log('Model loaded successfully:', modelPath);
            modelCache.set(modelPath, geometry);
            const waiting = loadingModels.get(modelPath) || [];
            console.log('Replacing', waiting.length, 'entities with loaded model');
            waiting.forEach(idx => replaceEntityWithModel(idx, geometry));
        } else {
            console.log('Model loading returned null:', modelPath);
        }
    } catch (err) {
        console.warn('Failed to load model:', modelPath, err.message);
    }
    
    loadingModels.delete(modelPath);
}

async function loadSourceModel(modelPath) {
    const baseUrl = `http://127.0.0.1:${modelServerPort}/`;
    const basePath = modelPath.replace('.mdl', '');
    
    try {
        // Fetch all three required files
        const mdlUrl = baseUrl + modelPath;
        const vvdUrl = baseUrl + basePath + '.vvd';
        
        // Try different VTX variants
        let vtxUrl = baseUrl + basePath + '.dx90.vtx';
        
        console.log('Fetching MDL:', mdlUrl);
        console.log('Fetching VVD:', vvdUrl);
        console.log('Fetching VTX:', vtxUrl);
        
        const [mdlRes, vvdRes] = await Promise.all([
            fetch(mdlUrl),
            fetch(vvdUrl)
        ]);
        
        // Try VTX variants
        let vtxRes = await fetch(vtxUrl);
        if (!vtxRes.ok) {
            vtxUrl = baseUrl + basePath + '.dx80.vtx';
            vtxRes = await fetch(vtxUrl);
        }
        if (!vtxRes.ok) {
            vtxUrl = baseUrl + basePath + '.sw.vtx';
            vtxRes = await fetch(vtxUrl);
        }
        
        if (!mdlRes.ok) {
            console.warn('MDL not found:', modelPath);
            return null;
        }
        if (!vvdRes.ok) {
            console.warn('VVD not found for:', modelPath);
            return null;
        }
        if (!vtxRes.ok) {
            console.warn('VTX not found for:', modelPath);
            return null;
        }
        
        const mdlBuffer = await mdlRes.arrayBuffer();
        const vvdBuffer = await vvdRes.arrayBuffer();
        const vtxBuffer = await vtxRes.arrayBuffer();
        
        console.log('Parsing model files...');
        console.log('MDL size:', mdlBuffer.byteLength);
        console.log('VVD size:', vvdBuffer.byteLength);
        console.log('VTX size:', vtxBuffer.byteLength);
        
        return parseSourceModel(mdlBuffer, vvdBuffer, vtxBuffer);
    } catch (err) {
        console.warn('Error loading model:', modelPath, err);
        return null;
    }
}

function parseSourceModel(mdlBuffer, vvdBuffer, vtxBuffer) {
    try {
        // Parse MDL to get texture info
        const mdlInfo = parseMDL(mdlBuffer);
        console.log('MDL textures:', mdlInfo.textures);
        console.log('MDL texture paths:', mdlInfo.texturePaths);
        
        // Parse VVD first to get vertices
        const vvd = parseVVD(vvdBuffer);
        if (!vvd) {
            console.warn('Failed to parse VVD');
            return null;
        }
        console.log('VVD parsed:', vvd.vertices.length, 'vertices');
        
        // Parse VTX to get indices
        const vtx = parseVTX(vtxBuffer);
        if (!vtx) {
            console.warn('Failed to parse VTX');
            return null;
        }
        console.log('VTX parsed:', vtx.indices.length, 'indices');
        
        // Build geometry
        const geometry = new THREE.BufferGeometry();
        
        const positions = new Float32Array(vvd.vertices.length * 3);
        const normals = new Float32Array(vvd.vertices.length * 3);
        const uvs = new Float32Array(vvd.vertices.length * 2);
        
        for (let i = 0; i < vvd.vertices.length; i++) {
            const v = vvd.vertices[i];
            // Source uses Z-up, Three.js uses Y-up
            positions[i * 3 + 0] = v.x;
            positions[i * 3 + 1] = v.z;
            positions[i * 3 + 2] = v.y;
            
            normals[i * 3 + 0] = v.nx;
            normals[i * 3 + 1] = v.nz;
            normals[i * 3 + 2] = v.ny;
            
            uvs[i * 2 + 0] = v.u;
            uvs[i * 2 + 1] = 1 - v.v; // Flip V coordinate
        }
        
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
        geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
        geometry.setIndex(vtx.indices);
        geometry.computeBoundingBox();
        
        // Store texture info in geometry userData
        geometry.userData = {
            textures: mdlInfo.textures,
            texturePaths: mdlInfo.texturePaths
        };
        
        console.log('Geometry created successfully');
        return geometry;
    } catch (err) {
        console.error('Error parsing model:', err);
        return null;
    }
}

function parseMDL(buffer) {
    const view = new DataView(buffer);
    const decoder = new TextDecoder('utf-8');
    
    // Check magic "IDST"
    const magic = view.getInt32(0, true);
    if (magic !== 0x54534449) {
        console.warn('Invalid MDL magic:', magic.toString(16));
        return { textures: [], texturePaths: [] };
    }
    
    const version = view.getInt32(4, true);
    console.log('MDL version:', version);
    
    // Read texture info
    const numTextures = view.getInt32(204, true);
    const textureOffset = view.getInt32(208, true);
    
    const numTexturePaths = view.getInt32(212, true);
    const texturePathOffset = view.getInt32(216, true);
    
    const textures = [];
    const texturePaths = [];
    
    // Read texture names
    for (let i = 0; i < numTextures; i++) {
        const texOff = textureOffset + i * 64; // mstudiotexture_t is 64 bytes
        const nameOffset = view.getInt32(texOff, true);
        
        // Read null-terminated string
        let name = '';
        let strOff = texOff + nameOffset;
        while (strOff < buffer.byteLength) {
            const char = view.getUint8(strOff);
            if (char === 0) break;
            name += String.fromCharCode(char);
            strOff++;
        }
        textures.push(name);
    }
    
    // Read texture paths
    for (let i = 0; i < numTexturePaths; i++) {
        const pathOff = texturePathOffset + i * 4;
        const pathOffset = view.getInt32(pathOff, true);
        
        let pathStr = '';
        let strOff = pathOff + pathOffset;
        while (strOff < buffer.byteLength) {
            const char = view.getUint8(strOff);
            if (char === 0) break;
            pathStr += String.fromCharCode(char);
            strOff++;
        }
        texturePaths.push(pathStr);
    }
    
    return { textures, texturePaths };
}

function parseVVD(buffer) {
    const view = new DataView(buffer);
    
    // Check magic "IDSV"
    const magic = view.getInt32(0, true);
    if (magic !== 0x56534449) {
        console.warn('Invalid VVD magic:', magic.toString(16));
        return null;
    }
    
    const version = view.getInt32(4, true);
    console.log('VVD version:', version);
    
    // Version 4 is standard
    if (version !== 4) {
        console.warn('Unexpected VVD version:', version);
    }
    
    const checksum = view.getInt32(8, true);
    const numLODs = view.getInt32(12, true);
    
    // LOD vertex counts (8 LODs max)
    const numLODVertices = [];
    for (let i = 0; i < 8; i++) {
        numLODVertices.push(view.getInt32(16 + i * 4, true));
    }
    
    const numFixups = view.getInt32(48, true);
    const fixupTableOffset = view.getInt32(52, true);
    const vertexDataOffset = view.getInt32(56, true);
    const tangentDataOffset = view.getInt32(60, true);
    
    console.log('VVD LOD 0 vertices:', numLODVertices[0]);
    console.log('VVD vertex data offset:', vertexDataOffset);
    
    const numVertices = numLODVertices[0];
    const vertices = [];
    
    // Each vertex is 48 bytes:
    // boneWeight[3] (12 bytes) + boneID[3] (3 bytes) + numBones (1 byte)
    // + position (12 bytes) + normal (12 bytes) + texCoord (8 bytes)
    for (let i = 0; i < numVertices; i++) {
        const offset = vertexDataOffset + i * 48;
        
        if (offset + 48 > buffer.byteLength) {
            console.warn('VVD buffer overflow at vertex', i);
            break;
        }
        
        vertices.push({
            x: view.getFloat32(offset + 16, true),
            y: view.getFloat32(offset + 20, true),
            z: view.getFloat32(offset + 24, true),
            nx: view.getFloat32(offset + 28, true),
            ny: view.getFloat32(offset + 32, true),
            nz: view.getFloat32(offset + 36, true),
            u: view.getFloat32(offset + 40, true),
            v: view.getFloat32(offset + 44, true)
        });
    }
    
    return { vertices, numLODs };
}

function parseVTX(buffer) {
    const view = new DataView(buffer);
    
    const version = view.getInt32(0, true);
    console.log('VTX version:', version);
    
    if (version !== 7) {
        console.warn('Unexpected VTX version:', version);
    }
    
    const vertCacheSize = view.getInt32(4, true);
    const maxBonesPerStrip = view.getUint16(8, true);
    const maxBonesPerTri = view.getUint16(10, true);
    const maxBonesPerVert = view.getInt32(12, true);
    const checksum = view.getInt32(16, true);
    const numLODs = view.getInt32(20, true);
    const materialReplacementListOffset = view.getInt32(24, true);
    const numBodyParts = view.getInt32(28, true);
    const bodyPartOffset = view.getInt32(32, true);
    
    console.log('VTX body parts:', numBodyParts, 'at offset', bodyPartOffset);
    
    const indices = [];
    
    // Parse body parts
    for (let bp = 0; bp < numBodyParts; bp++) {
        const bpOff = bodyPartOffset + bp * 8;
        const numModels = view.getInt32(bpOff, true);
        const modelOffset = view.getInt32(bpOff + 4, true);
        
        // Parse models in body part
        for (let m = 0; m < numModels; m++) {
            const mOff = bpOff + modelOffset + m * 8;
            const numModelLODs = view.getInt32(mOff, true);
            const lodOffset = view.getInt32(mOff + 4, true);
            
            // Only use LOD 0
            if (numModelLODs > 0) {
                const lOff = mOff + lodOffset;
                const numMeshes = view.getInt32(lOff, true);
                const meshOffset = view.getInt32(lOff + 4, true);
                const switchPoint = view.getFloat32(lOff + 8, true);
                
                // Parse meshes
                for (let mesh = 0; mesh < numMeshes; mesh++) {
                    const meshOff = lOff + meshOffset + mesh * 9;
                    const numStripGroups = view.getInt32(meshOff, true);
                    const stripGroupOffset = view.getInt32(meshOff + 4, true);
                    const meshFlags = view.getUint8(meshOff + 8);
                    
                    // Parse strip groups
                    for (let sg = 0; sg < numStripGroups; sg++) {
                        const sgOff = meshOff + stripGroupOffset + sg * 25;
                        
                        const numVerts = view.getInt32(sgOff, true);
                        const vertOffset = view.getInt32(sgOff + 4, true);
                        const numIdxs = view.getInt32(sgOff + 8, true);
                        const idxOffset = view.getInt32(sgOff + 12, true);
                        const numStrips = view.getInt32(sgOff + 16, true);
                        const stripOffset = view.getInt32(sgOff + 20, true);
                        const sgFlags = view.getUint8(sgOff + 24);
                        
                        // Build vertex lookup table
                        const vertLookup = [];
                        for (let v = 0; v < numVerts; v++) {
                            const vOff = sgOff + vertOffset + v * 9;
                            // Vertex structure: boneWeightIndex(1), numBones(1), origMeshVertID(2), boneID[3](3)
                            const origMeshVertID = view.getUint16(vOff + 4, true);
                            vertLookup.push(origMeshVertID);
                        }
                        
                        // Parse strips
                        for (let s = 0; s < numStrips; s++) {
                            const sOff = sgOff + stripOffset + s * 27;
                            const stripNumIndices = view.getInt32(sOff, true);
                            const stripIndexOffset = view.getInt32(sOff + 4, true);
                            const stripNumVerts = view.getInt32(sOff + 8, true);
                            const stripVertOffset = view.getInt32(sOff + 12, true);
                            const stripNumBones = view.getInt16(sOff + 16, true);
                            const stripFlags = view.getUint8(sOff + 18);
                            const stripNumBoneStateChanges = view.getInt32(sOff + 19, true);
                            const stripBoneStateChangeOffset = view.getInt32(sOff + 23, true);
                            
                            // Read indices
                            for (let i = 0; i < stripNumIndices; i++) {
                                const iOff = sgOff + idxOffset + (stripIndexOffset + i) * 2;
                                const idx = view.getUint16(iOff, true);
                                if (idx < vertLookup.length) {
                                    indices.push(vertLookup[idx]);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    
    return { indices };
}

async function replaceEntityWithModel(entityIndex, geometry) {
    if (!entityMeshes[entityIndex] || !geometry) return;
    
    const oldMesh = entityMeshes[entityIndex];
    const entity = dupeData.entities[entityIndex];
    
    // Try to load texture
    let material;
    const textureInfo = geometry.userData;
    
    if (textureInfo && textureInfo.textures && textureInfo.textures.length > 0 && textureInfo.texturePaths && textureInfo.texturePaths.length > 0) {
        const textureName = textureInfo.textures[0];
        const texturePath = textureInfo.texturePaths[0];
        
        // Build full material path
        const vmtPath = 'materials/' + texturePath + textureName + '.vmt';
        console.log('Looking for VMT:', vmtPath);
        
        const texture = await loadTexture(vmtPath);
        if (texture) {
            material = new THREE.MeshPhongMaterial({ 
                map: texture,
                transparent: false,
                opacity: 1.0
            });
        } else {
            material = new THREE.MeshPhongMaterial({ 
                color: 0x888888, 
                transparent: true, 
                opacity: 0.9 
            });
        }
    } else {
        material = new THREE.MeshPhongMaterial({ 
            color: 0x888888, 
            transparent: true, 
            opacity: 0.9 
        });
    }
    
    const newMesh = new THREE.Mesh(geometry.clone(), material);
    newMesh.position.copy(oldMesh.position);
    newMesh.rotation.copy(oldMesh.rotation);
    
    // Add wireframe
    const wireframe = new THREE.LineSegments(
        new THREE.EdgesGeometry(geometry),
        new THREE.LineBasicMaterial({ color: 0x88ccff, transparent: true, opacity: 0.3 })
    );
    newMesh.add(wireframe);
    
    // Replace in scene
    scene.remove(oldMesh);
    scene.add(newMesh);
    entityMeshes[entityIndex] = newMesh;
}

async function loadTexture(vmtPath) {
    // Check cache first
    if (textureCache.has(vmtPath)) {
        return textureCache.get(vmtPath);
    }
    
    try {
        const baseUrl = `http://127.0.0.1:${modelServerPort}/`;
        
        // First try to load VMT to find the actual texture
        const vmtRes = await fetch(baseUrl + vmtPath);
        if (!vmtRes.ok) {
            console.log('VMT not found:', vmtPath);
            return null;
        }
        
        const vmtText = await vmtRes.text();
        
        // Parse VMT to find $basetexture
        const basetextureMatch = vmtText.match(/\$basetexture["\s]+([^"\n\r]+)/i);
        if (!basetextureMatch) {
            console.log('No $basetexture in VMT');
            return null;
        }
        
        let vtfPath = basetextureMatch[1].trim().replace(/"/g, '');
        if (!vtfPath.startsWith('materials/')) {
            vtfPath = 'materials/' + vtfPath;
        }
        if (!vtfPath.endsWith('.vtf')) {
            vtfPath += '.vtf';
        }
        
        console.log('Loading VTF:', vtfPath);
        
        // Load VTF file
        const vtfRes = await fetch(baseUrl + vtfPath);
        if (!vtfRes.ok) {
            console.log('VTF not found:', vtfPath);
            return null;
        }
        
        const vtfBuffer = await vtfRes.arrayBuffer();
        const vtfData = parseVTF(vtfBuffer);
        
        if (!vtfData) {
            console.log('Failed to parse VTF');
            return null;
        }
        
        // Create Three.js texture
        const texture = new THREE.DataTexture(
            vtfData.data,
            vtfData.width,
            vtfData.height,
            THREE.RGBAFormat
        );
        texture.needsUpdate = true;
        texture.flipY = true;
        texture.wrapS = THREE.RepeatWrapping;
        texture.wrapT = THREE.RepeatWrapping;
        
        textureCache.set(vmtPath, texture);
        console.log('Texture loaded successfully:', vtfPath);
        return texture;
        
    } catch (err) {
        console.warn('Error loading texture:', err);
        return null;
    }
}

function updateEntityMesh(index) {
    const entity = dupeData.entities[index];
    const mesh = entityMeshes[index];
    if (!mesh || !entity) return;
    
    // Update position and rotation
    mesh.position.set(entity.position.x, entity.position.z, entity.position.y);
    mesh.rotation.set(
        THREE.MathUtils.degToRad(entity.rotation.x),
        THREE.MathUtils.degToRad(entity.rotation.z),
        THREE.MathUtils.degToRad(entity.rotation.y)
    );
    
    // Only replace geometry if it's a placeholder box (no loaded model)
    // Check if mesh has custom geometry by looking at vertex count
    // Boxes have 24 vertices, loaded models have more
    const vertexCount = mesh.geometry.attributes.position?.count || 0;
    if (vertexCount <= 24) {
        const size = getPropSize(entity.model);
        mesh.geometry.dispose();
        mesh.geometry = new THREE.BoxGeometry(size.x, size.z, size.y);
        if (mesh.children[0]) {
            mesh.children[0].geometry.dispose();
            mesh.children[0].geometry = new THREE.EdgesGeometry(mesh.geometry);
        }
    }
}

function deleteSelected() {
    if (selectedEntityIndex < 0) return;
    saveState();
    
    scene.remove(entityMeshes[selectedEntityIndex]);
    dupeData.entities.splice(selectedEntityIndex, 1);
    entityMeshes.splice(selectedEntityIndex, 1);
    
    dupeData.constraints = dupeData.constraints.filter(c => 
        c.ent1 !== selectedEntityIndex + 1 && c.ent2 !== selectedEntityIndex + 1
    ).map(c => {
        if (c.ent1 > selectedEntityIndex + 1) c.ent1--;
        if (c.ent2 > selectedEntityIndex + 1) c.ent2--;
        return c;
    });
    
    selectEntity(-1);
    updateEntityList();
    updateConstraintsList();
    updateConstraintLines();
}

function duplicateSelected() {
    if (selectedEntityIndex < 0) return;
    saveState();
    
    const copy = JSON.parse(JSON.stringify(dupeData.entities[selectedEntityIndex]));
    copy.position.x += gridSnap;
    copy.position.y += gridSnap;
    
    dupeData.entities.push(copy);
    createEntityMesh(copy, dupeData.entities.length - 1);
    updateEntityList();
    selectEntity(dupeData.entities.length - 1);
}

function selectEntity(index) {
    if (selectedEntityIndex >= 0 && entityMeshes[selectedEntityIndex]) {
        entityMeshes[selectedEntityIndex].material.emissive.setHex(0x000000);
    }
    
    selectedEntityIndex = index;
    
    if (index >= 0 && entityMeshes[index]) {
        entityMeshes[index].material.emissive.setHex(0x553333);
        const pos = entityMeshes[index].position;
        target.set(pos.x, pos.y, pos.z);
        updateCameraPosition();
    }
    
    updateEntityList();
    updatePropertiesPanel();
}

// ============================================
// CONSTRAINTS
// ============================================
function startConstraintMode(type) {
    currentConstraintType = type;
    constraintMode = true;
    constraintFirstEntity = selectedEntityIndex >= 0 ? selectedEntityIndex : -1;
    updateStatusBar(constraintFirstEntity >= 0 ? 
        `Select second entity for ${type}...` : 
        `Select first entity for ${type}...`);
}

function createConstraint(ent1Index, ent2Index) {
    saveState();
    const typeInfo = constraintTypes.find(c => c.type === currentConstraintType);
    dupeData.constraints.push({
        type: currentConstraintType,
        ent1: ent1Index + 1,
        ent2: ent2Index + 1,
        bone1: 0,
        bone2: 0,
        data: JSON.parse(JSON.stringify(typeInfo.data))
    });
    updateConstraintsList();
    updateConstraintLines();
}

function deleteConstraint(index) {
    saveState();
    dupeData.constraints.splice(index, 1);
    updateConstraintsList();
    updateConstraintLines();
}

function updateConstraintLines() {
    constraintLines.forEach(l => scene.remove(l));
    constraintLines = [];
    
    dupeData.constraints.forEach(con => {
        const ent1 = dupeData.entities[con.ent1 - 1];
        const ent2 = dupeData.entities[con.ent2 - 1];
        if (!ent1 || !ent2) return;
        
        const typeInfo = constraintTypes.find(c => c.type === con.type);
        const points = [
            new THREE.Vector3(ent1.position.x, ent1.position.z, ent1.position.y),
            new THREE.Vector3(ent2.position.x, ent2.position.z, ent2.position.y)
        ];
        
        const line = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(points),
            new THREE.LineBasicMaterial({ color: typeInfo?.color || 0xffffff })
        );
        scene.add(line);
        constraintLines.push(line);
    });
}

function updateConstraintsList() {
    const panel = document.getElementById('constraints');
    document.getElementById('constraint-count').textContent = dupeData.constraints.length;
    
    if (dupeData.constraints.length === 0) {
        panel.innerHTML = '<p style="color: #888; font-size: 12px;">No constraints</p>';
        return;
    }
    
    panel.innerHTML = dupeData.constraints.map((c, idx) => {
        const typeInfo = constraintTypes.find(t => t.type === c.type);
        const color = typeInfo ? '#' + typeInfo.color.toString(16).padStart(6, '0') : '#fff';
        return `<div class="constraint-item">
            <span style="color: ${color}">●</span>
            <span>${c.type}: ${c.ent1} ↔ ${c.ent2}</span>
            <button class="constraint-delete" onclick="deleteConstraint(${idx})">×</button>
        </div>`;
    }).join('');
}

// ============================================
// UI UPDATES
// ============================================
function updateEntityList() {
    const list = document.getElementById('entity-list');
    document.getElementById('entity-count').textContent = dupeData.entities.length;
    
    list.innerHTML = dupeData.entities.map((ent, idx) => {
        const shortModel = ent.model.split('/').pop();
        return `<div class="entity-item${idx === selectedEntityIndex ? ' selected' : ''}" onclick="selectEntity(${idx})">
            <div><span style="color: #e94560">#${idx + 1}</span> ${ent.class}</div>
            <div class="model-name">${shortModel}</div>
        </div>`;
    }).join('');
}

function updatePropertiesPanel() {
    const panel = document.getElementById('properties');
    
    if (selectedEntityIndex < 0) {
        panel.innerHTML = '<p style="color: #888; font-size: 12px;">Select an entity</p>';
        return;
    }
    
    const ent = dupeData.entities[selectedEntityIndex];
    panel.innerHTML = `
        <div class="prop-group">
            <div class="prop-group-title">Model</div>
            <input type="text" class="prop-input-full" value="${ent.model}" onchange="updateProperty('model', this.value)">
            <button class="toolbar-btn" style="width: 100%; margin-top: 5px;" onclick="openModelBrowser()">Browse</button>
        </div>
        <div class="prop-group">
            <div class="prop-group-title">Position</div>
            <div class="prop-row"><span class="prop-label">X</span><input type="number" class="prop-input" value="${ent.position.x}" step="${gridSnap}" onchange="updateProperty('position.x', parseFloat(this.value))"></div>
            <div class="prop-row"><span class="prop-label">Y</span><input type="number" class="prop-input" value="${ent.position.y}" step="${gridSnap}" onchange="updateProperty('position.y', parseFloat(this.value))"></div>
            <div class="prop-row"><span class="prop-label">Z</span><input type="number" class="prop-input" value="${ent.position.z}" step="${gridSnap}" onchange="updateProperty('position.z', parseFloat(this.value))"></div>
        </div>
        <div class="prop-group">
            <div class="prop-group-title">Rotation</div>
            <div class="prop-row"><span class="prop-label">Pitch</span><input type="number" class="prop-input" value="${ent.rotation.x}" step="15" onchange="updateProperty('rotation.x', parseFloat(this.value))"></div>
            <div class="prop-row"><span class="prop-label">Yaw</span><input type="number" class="prop-input" value="${ent.rotation.y}" step="15" onchange="updateProperty('rotation.y', parseFloat(this.value))"></div>
            <div class="prop-row"><span class="prop-label">Roll</span><input type="number" class="prop-input" value="${ent.rotation.z}" step="15" onchange="updateProperty('rotation.z', parseFloat(this.value))"></div>
        </div>
        <div class="prop-group">
            <div class="prop-group-title">Settings</div>
            <div class="prop-row"><span class="prop-label">Class</span><input type="text" class="prop-input" value="${ent.class}" onchange="updateProperty('class', this.value)"></div>
            <div class="prop-row"><span class="prop-label">Skin</span><input type="number" class="prop-input" value="${ent.skin}" min="0" onchange="updateProperty('skin', parseInt(this.value))"></div>
            <div class="prop-row"><span class="prop-label">Frozen</span><input type="checkbox" ${ent.frozen ? 'checked' : ''} onchange="updateProperty('frozen', this.checked)"></div>
        </div>
    `;
}

function updateProperty(path, value) {
    if (selectedEntityIndex < 0) return;
    saveState();
    
    const ent = dupeData.entities[selectedEntityIndex];
    const parts = path.split('.');
    if (parts.length === 1) ent[parts[0]] = value;
    else ent[parts[0]][parts[1]] = value;
    
    updateEntityMesh(selectedEntityIndex);
    updateEntityList();
    updateConstraintLines();
}

function updateStatusBar(msg) {
    const info = document.getElementById('viewport-info');
    info.innerHTML = msg ? 
        `<div style="color: #e94560; font-weight: bold;">${msg}</div>` :
        `<div>LMB: Select | RMB: Orbit | Scroll: Zoom | MMB: Pan</div><div>G: Move | R: Rotate | Arrows: Nudge | Ctrl+Z: Undo</div>`;
}

// ============================================
// MODEL BROWSER
// ============================================
const commonModels = [
    'models/props_c17/oildrum001.mdl',
    'models/props_c17/oildrum001_explosive.mdl',
    'models/props_c17/furniturecouch001a.mdl',
    'models/props_c17/furnituretable001a.mdl',
    'models/props_c17/FurnitureChair001a.mdl',
    'models/props_junk/wood_crate001a.mdl',
    'models/props_junk/wood_crate002a.mdl',
    'models/props_junk/cardboard_box001a.mdl',
    'models/props_junk/TrafficCone001a.mdl',
    'models/props_borealis/bluebarrel001.mdl',
    'models/props_phx/gears/spur9.mdl',
    'models/props_phx/gears/spur12.mdl',
    'models/props_phx/gears/spur24.mdl',
    'models/props_phx/wheels/747wheel.mdl',
    'models/props_phx/wheels/monster_truck.mdl',
    'models/props_phx/construct/metal_plate1.mdl',
    'models/props_phx/construct/metal_plate2.mdl',
    'models/hunter/plates/plate1x1.mdl',
    'models/hunter/plates/plate2x2.mdl',
    'models/hunter/plates/plate4x4.mdl',
    'models/hunter/blocks/cube1x1x1.mdl',
    'models/hunter/blocks/cube2x2x2.mdl',
    'models/hunter/misc/sphere1x1.mdl',
    'models/sprops/rectangles/size_1/rect_12x12x3.mdl',
    'models/sprops/cuboids/height12/size_1/cube_12x12x12.mdl',
    'models/sprops/geometry/sphere_12.mdl',
    'models/beer/wiremod/gate_e2.mdl',
];

let filteredModels = [...commonModels];

function openModelBrowser() {
    document.getElementById('modal-overlay').classList.add('active');
    document.getElementById('model-browser').classList.add('active');
    document.getElementById('model-search').value = '';
    
    const allModels = [...commonModels];
    gmodModelList.forEach(m => { if (!allModels.includes(m)) allModels.push(m); });
    filteredModels = allModels;
    renderModelList();
}

function closeModelBrowser() {
    document.getElementById('modal-overlay').classList.remove('active');
    document.getElementById('model-browser').classList.remove('active');
}

function filterModels() {
    const search = document.getElementById('model-search').value.toLowerCase();
    const allModels = [...commonModels];
    gmodModelList.forEach(m => { if (!allModels.includes(m)) allModels.push(m); });
    filteredModels = allModels.filter(m => m.toLowerCase().includes(search));
    renderModelList();
}

function renderModelList() {
    document.getElementById('model-list').innerHTML = filteredModels.slice(0, 200).map(model => {
        const parts = model.split('/');
        return `<div class="model-item" onclick="selectModel('${model}')">
            <span style="color: #888">${parts.slice(1, -1).join('/')}/</span>${parts.pop()}
        </div>`;
    }).join('') + (filteredModels.length > 200 ? '<p style="color:#888;padding:10px;">...and more. Use search to filter.</p>' : '');
}

function selectModel(model) {
    if (selectedEntityIndex >= 0) {
        saveState();
        dupeData.entities[selectedEntityIndex].model = model;
        
        // Recreate the mesh with the new model
        const oldMesh = entityMeshes[selectedEntityIndex];
        if (oldMesh) {
            scene.remove(oldMesh);
        }
        createEntityMesh(dupeData.entities[selectedEntityIndex], selectedEntityIndex);
        
        // Restore selection highlight
        if (entityMeshes[selectedEntityIndex]) {
            entityMeshes[selectedEntityIndex].material.emissive.setHex(0x553333);
        }
        
        updatePropertiesPanel();
        updateEntityList();
    } else {
        addEntity(model);
    }
    closeModelBrowser();
}

// ============================================
// TRANSFORM & SNAP
// ============================================
function setTransformMode(mode) {
    transformMode = mode;
    document.querySelectorAll('.mode-btn').forEach(btn => btn.classList.remove('active'));
    document.getElementById('mode-' + mode)?.classList.add('active');
}

function toggleSnap() {
    snapEnabled = !snapEnabled;
    const btn = document.getElementById('snap-toggle');
    btn.textContent = snapEnabled ? `Snap: ${gridSnap}` : 'Snap: Off';
    btn.classList.toggle('active', snapEnabled);
}

function setGridSnap(size) {
    gridSnap = size;
    if (snapEnabled) document.getElementById('snap-toggle').textContent = `Snap: ${gridSnap}`;
}

// ============================================
// FILE OPERATIONS
// ============================================
function newDupe() {
    if (dupeData.entities.length > 0 && !confirm('Create new dupe?')) return;
    
    entityMeshes.forEach(m => scene.remove(m));
    entityMeshes = [];
    constraintLines.forEach(l => scene.remove(l));
    constraintLines = [];
    
    dupeData = { name: 'Untitled', description: '', entities: [], constraints: [] };
    undoStack = [];
    redoStack = [];
    selectedEntityIndex = -1;
    updateEntityList();
    updatePropertiesPanel();
    updateConstraintsList();
}

async function saveDupe() {
    const result = await ipcRenderer.invoke('save-dupe', dupeData);
    if (result.success) alert('Saved: ' + result.path);
}

async function loadDupe() {
    const result = await ipcRenderer.invoke('load-dupe');
    if (result.success) {
        entityMeshes.forEach(m => scene.remove(m));
        entityMeshes = [];
        constraintLines.forEach(l => scene.remove(l));
        constraintLines = [];
        
        dupeData = result.data;
        undoStack = [];
        redoStack = [];
        dupeData.entities.forEach((ent, idx) => createEntityMesh(ent, idx));
        
        selectedEntityIndex = -1;
        updateEntityList();
        updatePropertiesPanel();
        updateConstraintsList();
        updateConstraintLines();
    }
}

async function exportAD2() {
    if (dupeData.entities.length === 0) { alert('Add entities first!'); return; }
    const result = await ipcRenderer.invoke('export-ad2', dupeData);
    if (result.success) alert('Exported: ' + result.path);
}

// ============================================
// SETTINGS
// ============================================
function openSettings() {
    document.getElementById('settings-overlay').classList.add('active');
    document.getElementById('settings-modal').classList.add('active');
    document.getElementById('gmod-path').value = gmodPath || '';
    document.getElementById('load-3d-models').checked = load3DModels;
    document.getElementById('server-status').innerHTML = modelServerRunning ? 
        `<span style="color: #00ff88;">● Running on port ${modelServerPort}</span>` :
        `<span style="color: #ff4444;">● Not running</span>`;
}

function closeSettings() {
    document.getElementById('settings-overlay').classList.remove('active');
    document.getElementById('settings-modal').classList.remove('active');
    load3DModels = document.getElementById('load-3d-models').checked;
    localStorage.setItem('load3DModels', load3DModels);
}

async function selectGmodFolder() {
    console.log('selectGmodFolder called');
    const result = await ipcRenderer.invoke('select-gmod-folder');
    console.log('Folder selection result:', result);
    
    if (result.success) {
        gmodPath = result.path;
        console.log('Selected path:', gmodPath);
        localStorage.setItem('gmodPath', gmodPath);
        document.getElementById('gmod-path').value = gmodPath;
        
        const status = document.getElementById('model-scan-status');
        status.style.display = 'block';
        status.textContent = 'Starting server...';
        
        try {
            console.log('Invoking start-model-server...');
            const serverResult = await ipcRenderer.invoke('start-model-server', gmodPath);
            console.log('Server result:', serverResult);
            
            if (serverResult.success) {
                modelServerPort = serverResult.port;
                modelServerRunning = true;
                document.getElementById('server-status').innerHTML = `<span style="color: #00ff88;">● Running on port ${modelServerPort}</span>`;
                status.textContent = 'Server started!';
            } else {
                document.getElementById('server-status').innerHTML = `<span style="color: #ff4444;">● Error: ${serverResult.error || 'Unknown error'}</span>`;
                status.textContent = 'Server failed: ' + (serverResult.error || 'Unknown');
                status.style.color = '#ff4444';
            }
        } catch (err) {
            console.error('Server start error:', err);
            document.getElementById('server-status').innerHTML = `<span style="color: #ff4444;">● Exception: ${err.message}</span>`;
            status.textContent = 'Exception: ' + err.message;
            status.style.color = '#ff4444';
        }
        
        status.textContent = 'Scanning models...';
        await scanGmodModels();
        
        status.textContent = `Found ${gmodModelList.length} models!`;
        status.style.color = '#00ff88';
        setTimeout(() => { status.style.display = 'none'; status.style.color = ''; }, 3000);
    }
}

async function scanGmodModels() {
    if (!gmodPath) return;
    gmodModelList = [];
    
    // First, scan VPKs for base game models
    console.log('Scanning VPK files...');
    const vpkResult = await ipcRenderer.invoke('scan-vpks', gmodPath);
    if (vpkResult.logs) {
        vpkResult.logs.forEach(log => console.log('  [VPK]', log));
    }
    if (vpkResult.success && vpkResult.models.length > 0) {
        gmodModelList.push(...vpkResult.models);
        console.log(`Found ${vpkResult.models.length} models in VPKs`);
    }
    
    // Also scan loose files
    const dirs = [
        path.join(gmodPath, 'garrysmod', 'models'),
        path.join(gmodPath, 'garrysmod', 'download', 'models'),
    ];
    
    console.log('Scanning loose model files...');
    
    for (const dir of dirs) {
        console.log('Checking:', dir);
        const result = await ipcRenderer.invoke('list-models', dir);
        if (result.success && result.models.length > 0) {
            console.log(`  Found ${result.models.length} models in ${dir}`);
            gmodModelList.push(...result.models.map(m => 'models/' + m));
        } else {
            console.log(`  No models found`);
        }
    }
    
    // Scan legacy addons folder
    const addonsPath = path.join(gmodPath, 'garrysmod', 'addons');
    console.log('Checking legacy addons:', addonsPath);
    const addonsResult = await ipcRenderer.invoke('list-addon-models', addonsPath);
    if (addonsResult.success && addonsResult.models.length > 0) {
        gmodModelList.push(...addonsResult.models);
        console.log(`Found ${addonsResult.models.length} models in legacy addons`);
    }
    
    // Scan Steam Workshop folder
    const steamappsPath = path.dirname(path.dirname(gmodPath));
    const workshopPath = path.join(steamappsPath, 'workshop', 'content', '4000');
    console.log('Checking Workshop folder:', workshopPath);
    const workshopResult = await ipcRenderer.invoke('list-workshop-models', workshopPath);
    if (workshopResult.logs) {
        workshopResult.logs.forEach(log => console.log('  [Workshop]', log));
    }
    if (workshopResult.success && workshopResult.models.length > 0) {
        gmodModelList.push(...workshopResult.models);
        console.log(`Found ${workshopResult.models.length} models in Workshop`);
    }
    
    // Remove duplicates
    gmodModelList = [...new Set(gmodModelList)];
    
    console.log(`Total found: ${gmodModelList.length} models`);
}

// ============================================
// INIT
// ============================================
window.addEventListener('DOMContentLoaded', async () => {
    initThree();
    updateEntityList();
    updateConstraintsList();
    updateStatusBar('');
    
    if (gmodPath) {
        const serverResult = await ipcRenderer.invoke('start-model-server', gmodPath);
        if (serverResult.success) {
            modelServerPort = serverResult.port;
            modelServerRunning = true;
        }
        await scanGmodModels();
    }
    
    addEntity();
});
