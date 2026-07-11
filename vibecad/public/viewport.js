// VibeCAD viewport — studio-lit three.js scene with animated part diffing,
// a DOM view cube, camera tweening, render modes, and STL import/export.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

const BG = 0xf6f4ef;

const easeOutBack = (t) => { const c = 1.70158; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); };
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

export class Viewport {
  constructor(container, cubeEl) {
    this.container = container;
    this.mode = 'live';
    this.shadowsOn = true;
    this.autoRotate = false;

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BG);
    this.scene.fog = new THREE.Fog(BG, 800, 2200);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    this.camera = new THREE.PerspectiveCamera(36, 1, 0.1, 5000);
    this.camera.position.set(120, 90, 150);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.55;
    this.controls.addEventListener('start', () => { this.camTween = null; });

    // lights
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(90, 160, 110);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0004;
    key.shadow.radius = 6;
    this.keyLight = key;
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xfff4e6, 0.35);
    fill.position.set(-120, 60, -80);
    this.scene.add(fill);
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.25));

    // soft ground shadow
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(4000, 4000),
      new THREE.ShadowMaterial({ opacity: 0.16 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

    this.modelGroup = new THREE.Group();
    this.scene.add(this.modelGroup);
    this.importGroup = new THREE.Group();
    this.scene.add(this.importGroup);

    this.meshes = new Map();   // name -> mesh
    this.anims = [];           // {mesh, t0, dur, from, to, kill}
    this.camTween = null;
    this.lastFitRadius = 0;

    this._buildViewCube(cubeEl);

    const ro = new ResizeObserver(() => this._resize());
    ro.observe(container);
    this._resize();

    this._clock = new THREE.Clock();
    this.renderer.setAnimationLoop(() => this._tick());
  }

  _resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  _tick() {
    const now = performance.now();

    for (let i = this.anims.length - 1; i >= 0; i--) {
      const a = this.anims[i];
      const t = Math.min(1, (now - a.t0) / a.dur);
      const k = a.ease(t);
      a.mesh.scale.setScalar(Math.max(0.0001, a.from + (a.to - a.from) * k));
      if (t >= 1) {
        if (a.kill) {
          a.mesh.parent?.remove(a.mesh);
          a.mesh.geometry.dispose();
          this._disposeMaterial(a.mesh.material);
        }
        this.anims.splice(i, 1);
      }
    }

    if (this.camTween) {
      const c = this.camTween;
      const t = Math.min(1, (now - c.t0) / c.dur);
      const k = easeInOut(t);
      this.camera.position.lerpVectors(c.fromPos, c.toPos, k);
      this.controls.target.lerpVectors(c.fromTarget, c.toTarget, k);
      if (t >= 1) this.camTween = null;
    }

    this.controls.autoRotate = this.autoRotate;
    this.controls.autoRotateSpeed = 0.9;
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this._updateViewCube();
  }

  // --- parts -----------------------------------------------------------------

  _makeMaterial(item) {
    const st = item.style || {};
    const m = new THREE.MeshStandardMaterial({
      color: item.color || new THREE.Color('#ece7dc'),
      roughness: st.roughness ?? 0.55,
      metalness: st.metalness ?? 0.05,
      envMapIntensity: 0.65,
      flatShading: Boolean(st.flat),
    });
    if (st.tex) {
      const t = new THREE.CanvasTexture(st.tex.canvas);
      t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = 8;
      if (st.tex.pixelated) t.magFilter = THREE.NearestFilter;
      m.map = t;
      if (st.bump) {
        m.bumpMap = t;
        m.bumpScale = st.bump;
      }
    }
    if (st.emissive) {
      m.emissive = st.emissive;
      m.emissiveIntensity = st.glow ?? 1;
      if (st.tex) m.emissiveMap = m.map;
    }
    m.userData.baseOpacity = st.opacity ?? 1;
    // GMod textures load async — keep the entry so refreshTextures() can
    // repaint the map and pick up its alpha channel when the pixels land
    if (st.tex?.gmodEntry) m.userData.gmodEntry = st.tex.gmodEntry;
    if (st.tex?.gmodName) m.userData.gmodName = st.tex.gmodName;
    return m;
  }

  _disposeMaterial(m) {
    if (!m) return;
    m.map?.dispose();
    m.bumpMap?.dispose();
    m.dispose();
  }

  _applyMode(mesh) {
    const m = mesh.material;
    const base = m.userData.baseOpacity ?? 1;
    const texAlpha = Boolean(m.userData.gmodEntry?.hasAlpha);
    m.wireframe = this.mode === 'wire';
    m.transparent = this.mode === 'xray' || base < 1 || texAlpha;
    m.opacity = this.mode === 'xray' ? Math.min(0.45, base) : base;
    // cutout-style textures keep writing depth; translucent colors don't
    m.depthWrite = this.mode !== 'xray' && base >= 1;
    m.needsUpdate = true;
  }

  /** Repaint canvas textures after an async GMod texture load. */
  refreshTextures() {
    const touch = (m) => {
      if (m.map) m.map.needsUpdate = true;
      if (m.bumpMap) m.bumpMap.needsUpdate = true;
      if (m.emissiveMap) m.emissiveMap.needsUpdate = true;
    };
    for (const [, mesh] of this.meshes) {
      touch(mesh.material);
      this._applyMode(mesh); // alpha flag may have just arrived
    }
    for (const mesh of this.importGroup.children) touch(mesh.material);
  }

  /** Diff the assembly against `list` ({name, color, part}) with pop-in/out animation. */
  setParts(list) {
    const incoming = new Set(list.map((p) => p.name));
    const now = performance.now();

    // removals
    for (const [name, mesh] of this.meshes) {
      if (!incoming.has(name)) {
        this.meshes.delete(name);
        this.anims.push({ mesh, t0: now, dur: 260, from: mesh.scale.x, to: 0, ease: easeInOut, kill: true });
      }
    }

    let newIndex = 0;
    for (const item of list) {
      const geom = item.part.baked();
      let mesh = this.meshes.get(item.name);
      if (mesh) {
        mesh.geometry.dispose();
        mesh.geometry = geom;
        this._disposeMaterial(mesh.material);
        mesh.material = this._makeMaterial(item);
      } else {
        mesh = new THREE.Mesh(geom, this._makeMaterial(item));
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.name = item.name;
        this.modelGroup.add(mesh);
        this.meshes.set(item.name, mesh);
        // staggered pop-in
        mesh.scale.setScalar(0.0001);
        this.anims.push({ mesh, t0: now + newIndex * 90, dur: 520, from: 0, to: 1, ease: easeOutBack });
        newIndex++;
      }
      this._applyMode(mesh);
    }

    this._fitShadowCamera();
    this._maybeFrame();
  }

  clearParts() {
    for (const [, mesh] of this.meshes) {
      mesh.parent?.remove(mesh);
      mesh.geometry.dispose();
      this._disposeMaterial(mesh.material);
    }
    this.meshes.clear();
    this.lastFitRadius = 0;
  }

  setPartVisible(name, visible) {
    const m = this.meshes.get(name);
    if (m) m.visible = visible;
  }

  partsInfo() {
    return [...this.meshes.values()].map((m) => {
      let color = `#${m.material.color.getHexString()}`;
      const map = m.material.map;
      if (map?.image?.getContext) {
        // textured part — sample the canvas center for the swatch
        const s = map.image.width;
        const px = map.image.getContext('2d').getImageData(s / 2, s / 2, 1, 1).data;
        color = `rgb(${px[0]},${px[1]},${px[2]})`;
      }
      return { name: m.name, color, visible: m.visible };
    });
  }

  // --- framing ----------------------------------------------------------------

  _bounds() {
    const box = new THREE.Box3();
    let any = false;
    for (const [, m] of this.meshes) {
      if (!m.visible) continue;
      box.expandByObject(m);
      any = true;
    }
    for (const m of this.importGroup.children) { box.expandByObject(m); any = true; }
    return any ? box : null;
  }

  _fitShadowCamera() {
    const box = this._bounds();
    if (!box) return;
    const r = box.getBoundingSphere(new THREE.Sphere()).radius * 1.6 + 10;
    const cam = this.keyLight.shadow.camera;
    cam.left = -r; cam.right = r; cam.top = r; cam.bottom = -r;
    cam.near = 1; cam.far = 600 + r * 4;
    cam.updateProjectionMatrix();
  }

  _maybeFrame() {
    const box = this._bounds();
    if (!box) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const grew = this.lastFitRadius === 0 || sphere.radius > this.lastFitRadius * 1.3 || sphere.radius < this.lastFitRadius * 0.55;
    if (grew) this.frame();
  }

  frame(immediate = false) {
    const box = this._bounds();
    if (!box) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    this.lastFitRadius = sphere.radius;
    const dist = (sphere.radius * 1.45) / Math.tan((this.camera.fov * Math.PI) / 360) + sphere.radius * 0.2;
    const dir = this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() < 1e-6) dir.set(1, 0.8, 1.2);
    dir.normalize();
    if (dir.y < 0.25) dir.y = 0.25;
    dir.normalize();
    const toPos = sphere.center.clone().add(dir.multiplyScalar(dist));
    this._tweenCamera(toPos, sphere.center, immediate ? 0 : 850);
  }

  _tweenCamera(toPos, toTarget, dur) {
    if (dur <= 0) {
      this.camera.position.copy(toPos);
      this.controls.target.copy(toTarget);
      return;
    }
    this.camTween = {
      t0: performance.now(), dur,
      fromPos: this.camera.position.clone(), toPos,
      fromTarget: this.controls.target.clone(), toTarget,
    };
  }

  viewFrom(axis) {
    const box = this._bounds();
    const sphere = box ? box.getBoundingSphere(new THREE.Sphere()) : new THREE.Sphere(new THREE.Vector3(0, 30, 0), 60);
    const dist = (sphere.radius * 1.45) / Math.tan((this.camera.fov * Math.PI) / 360) + sphere.radius * 0.2;
    const dirs = {
      front: [0, 0.12, 1], back: [0, 0.12, -1],
      right: [1, 0.12, 0], left: [-1, 0.12, 0],
      top: [0.001, 1, 0.001], bottom: [0.001, -1, 0.001],
      home: [0.8, 0.55, 1],
    };
    const d = new THREE.Vector3(...(dirs[axis] || dirs.home)).normalize();
    this._tweenCamera(sphere.center.clone().add(d.multiplyScalar(dist)), sphere.center, 700);
  }

  zoom(factor) {
    const v = this.camera.position.clone().sub(this.controls.target).multiplyScalar(factor);
    this._tweenCamera(this.controls.target.clone().add(v), this.controls.target.clone(), 280);
  }

  setMode(mode) {
    this.mode = mode;
    for (const [, m] of this.meshes) this._applyMode(m);
    for (const m of this.importGroup.children) this._applyMode(m);
  }

  setShadows(on) {
    this.shadowsOn = on;
    this.renderer.shadowMap.enabled = on;
    for (const [, m] of this.meshes) m.material.needsUpdate = true;
  }

  // --- view cube ---------------------------------------------------------------

  _buildViewCube(host) {
    if (!host) return;
    this.cubeEl = document.createElement('div');
    this.cubeEl.className = 'vc-cube';
    const faces = [
      ['FRONT', 'front', 'rotateY(0deg)'],
      ['BACK', 'back', 'rotateY(180deg)'],
      ['RIGHT', 'right', 'rotateY(90deg)'],
      ['LEFT', 'left', 'rotateY(-90deg)'],
      ['TOP', 'top', 'rotateX(90deg)'],
      ['BOT', 'bottom', 'rotateX(-90deg)'],
    ];
    for (const [label, axis, rot] of faces) {
      const f = document.createElement('button');
      f.className = 'vc-face';
      f.textContent = label;
      f.style.transform = `${rot} translateZ(31px)`;
      f.addEventListener('click', () => this.viewFrom(axis));
      this.cubeEl.appendChild(f);
    }
    host.appendChild(this.cubeEl);
  }

  _updateViewCube() {
    if (!this.cubeEl) return;
    // orbit angles → CSS rotations (avoids the handedness flip that mirrors labels)
    const off = this.camera.position.clone().sub(this.controls.target);
    const s = new THREE.Spherical().setFromVector3(off);
    const tilt = THREE.MathUtils.radToDeg(s.phi) - 90;
    const spin = -THREE.MathUtils.radToDeg(s.theta);
    this.cubeEl.style.transform = `rotateX(${tilt.toFixed(2)}deg) rotateY(${spin.toFixed(2)}deg)`;
  }

  // --- io ------------------------------------------------------------------------

  exportSTL(filename) {
    this.modelGroup.updateMatrixWorld(true);
    const exporter = new STLExporter();
    const data = exporter.parse(this.modelGroup, { binary: true });
    const blob = new Blob([data], { type: 'model/stl' });
    downloadBlob(blob, filename);
  }

  async exportGLB(filename) {
    const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
    this.modelGroup.updateMatrixWorld(true);
    const glb = await new GLTFExporter().parseAsync(this.modelGroup, { binary: true });
    downloadBlob(new Blob([glb], { type: 'model/gltf-binary' }), filename);
  }

  snapshotPNG(filename) {
    this.renderer.render(this.scene, this.camera);
    this.renderer.domElement.toBlob((blob) => blob && downloadBlob(blob, filename), 'image/png');
  }

  importSTL(arrayBuffer, name) {
    const geom = new STLLoader().parse(arrayBuffer);
    geom.computeVertexNormals();
    geom.center();
    geom.computeBoundingBox();
    geom.translate(0, -geom.boundingBox.min.y, 0); // sit on ground
    const mesh = new THREE.Mesh(geom, this._makeMaterial({ color: new THREE.Color('#b9b6ae') }));
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = name;
    this.importGroup.add(mesh);
    const now = performance.now();
    mesh.scale.setScalar(0.0001);
    this.anims.push({ mesh, t0: now, dur: 520, from: 0, to: 1, ease: easeOutBack });
    this.frame();
  }

  clearImports() {
    for (const m of [...this.importGroup.children]) {
      this.importGroup.remove(m);
      m.geometry.dispose();
    }
  }
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
