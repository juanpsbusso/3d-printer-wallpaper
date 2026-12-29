import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { unzipSync, strFromU8 } from 'fflate';
import { buildPrinterAssembly, PRINTER_MODELS } from './printers.js';
import { createPresetGeometry, MODEL_PRESETS } from './presets.js';

// --- GENERAL CONFIGURATION & PERSISTENT STATE ---
const BED_SIZE = 160;
const BUILD_HEIGHT = 150;
const LAYER_HEIGHT = 0.55;
const BEAD_RADIUS = 0.34;
const BED_SURFACE_Y = 20;
const DB_NAME = 'PrinterSimWallpaperDB';
const DB_STORE = 'stateStore';
const SETTINGS_KEY = 'appSettings_v7';
const MODEL_KEY = 'customModel_v7';
const WE_LAST_PROPS_KEY = 'weLastSnapshot_v7';

const defaultSettings = {
  printerModel: 'voron',
  modelPreset: 'torus_knot',
  showHud: true,
  filamentColor: '#00a8ff',
  use3mfColors: true,
  enableInfill: true,
  infillDensity: 25,
  printerColor: '#242730',
  chassisOpacity: 0.35,
  bedColor: '#181a20',
  showBedGrid: true,
  bedGridColor: '#3a4052',
  nozzleColor: '#f1c40f',
  nightEdgeColor: '#00d2ff',
  bgColor: '#0d0f14',
  printSpeed: 1.0,
  nightMode: false,
  reverseLoop: true,
  lockCamera: false,
  autoRotate: true,
  rotateSpeed: 0.4,
  modelScale: 100,
  rotX: 0,
  rotY: 0,
  rotZ: 0,
  camPos: [205, BED_SURFACE_Y + 143, 225],
  camTarget: [0, BED_SURFACE_Y + 38, 0]
};

let hasSavedLocalSettings = false;

function loadSyncSettings() {
  try {
    const rawLocal = localStorage.getItem(SETTINGS_KEY);
    if (rawLocal) {
      hasSavedLocalSettings = true;
      return { ...defaultSettings, ...JSON.parse(rawLocal) };
    }
  } catch (e) { /* ignore */ }

  try {
    if (window.name && window.name.startsWith('PSIM:')) {
      hasSavedLocalSettings = true;
      return { ...defaultSettings, ...JSON.parse(window.name.slice(5)) };
    }
  } catch (e) { /* ignore */ }

  return { ...defaultSettings };
}

let appState = loadSyncSettings();

let lastWEProps = (() => {
  try {
    return JSON.parse(localStorage.getItem(WE_LAST_PROPS_KEY) || '{}');
  } catch (e) {
    return {};
  }
})();

// --- INDEXEDDB PERSISTENT DISK STORAGE ---
function openStateDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(key) {
  try {
    const db = await openStateDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readonly');
      const req = tx.objectStore(DB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    return null;
  }
}

async function dbSet(key, val) {
  try {
    const db = await openStateDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* ignore */ }
}

function saveSettings() {
  const snapshot = JSON.parse(JSON.stringify(appState));
  const serialized = JSON.stringify(snapshot);
  try {
    window.name = 'PSIM:' + serialized;
  } catch (e) { /* ignore */ }
  try {
    localStorage.setItem(SETTINGS_KEY, serialized);
  } catch (e) { /* ignore */ }
  dbSet(SETTINGS_KEY, snapshot);
}

let printSpeed = appState.printSpeed;
let lastNonZeroSpeed = appState.printSpeed > 0 ? appState.printSpeed : 1.0;
let isInfillEnabled = appState.enableInfill;
let infillDensity = appState.infillDensity;
let use3mfColors = appState.use3mfColors;
let currentSegmentFloat = 0;
let totalSegments = 0;
let layerStartIndices = [];
let toolpathPoints = [];
let isReverseLoop = appState.reverseLoop;
let printDirection = 1;
let isCameraLocked = appState.lockCamera;
let isNightMode = appState.nightMode;
let currentModelTriangles = [];
let currentModelHasEmbeddedColors = false;
let userBgColor = appState.bgColor;

// --- SCENE, CAMERA & RENDERER ---
const canvas = document.getElementById('canvas3d');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;

const scene = new THREE.Scene();
scene.background = new THREE.Color(userBgColor);
scene.fog = new THREE.FogExp2(userBgColor, 0.0015);

const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 1, 1500);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.enablePan = true;
controls.screenSpacePanning = true;
controls.enableZoom = true;
controls.rotateSpeed = 0.45;
controls.zoomSpeed = 0.85;
controls.panSpeed = 0.7;
controls.minDistance = 75;
controls.maxDistance = 650;
controls.autoRotate = appState.autoRotate;
controls.autoRotateSpeed = appState.rotateSpeed;

camera.position.set(appState.camPos[0], appState.camPos[1], appState.camPos[2]);
controls.target.set(appState.camTarget[0], appState.camTarget[1], appState.camTarget[2]);
controls.update();

let camSaveTimeout = null;
function scheduleCameraSave() {
  clearTimeout(camSaveTimeout);
  camSaveTimeout = setTimeout(() => {
    appState.camPos = [
      Number(camera.position.x.toFixed(2)),
      Number(camera.position.y.toFixed(2)),
      Number(camera.position.z.toFixed(2))
    ];
    appState.camTarget = [
      Number(controls.target.x.toFixed(2)),
      Number(controls.target.y.toFixed(2)),
      Number(controls.target.z.toFixed(2))
    ];
    saveSettings();
  }, 150);
}

controls.addEventListener('change', scheduleCameraSave);
controls.addEventListener('end', scheduleCameraSave);
canvas.addEventListener('pointerdown', () => window.focus());

// Reliable mouse-wheel zoom on window (capture phase) for both browser and Wallpaper Engine CEF
const _wheelOffset = new THREE.Vector3();
window.addEventListener('wheel', (e) => {
  if (isCameraLocked) return;
  if (e.target && e.target.closest && e.target.closest('#ui-container')) return;
  e.preventDefault();
  e.stopPropagation();

  const rawDelta = e.deltaY !== 0 ? e.deltaY : -(e.wheelDelta || 0);
  if (rawDelta === 0) return;

  const dir = Math.sign(rawDelta);
  const factor = dir > 0 ? 1.09 : 1 / 1.09;
  _wheelOffset.subVectors(camera.position, controls.target);
  const newRadius = THREE.MathUtils.clamp(
    _wheelOffset.length() * factor,
    controls.minDistance,
    controls.maxDistance
  );
  _wheelOffset.setLength(newRadius);
  camera.position.copy(controls.target).add(_wheelOffset);
  controls.update();
  scheduleCameraSave();
}, { passive: false, capture: true });

// --- LIGHTING ---
const ambientLight = new THREE.AmbientLight(0xffffff, 0.42);
scene.add(ambientLight);

const keyLight = new THREE.DirectionalLight(0xffffff, 1.55);
keyLight.position.set(160, 280, 190);
keyLight.castShadow = true;
keyLight.shadow.mapSize.width = 2048;
keyLight.shadow.mapSize.height = 2048;
keyLight.shadow.camera.left = -140;
keyLight.shadow.camera.right = 140;
keyLight.shadow.camera.top = 180;
keyLight.shadow.camera.bottom = -80;
keyLight.shadow.camera.near = 50;
keyLight.shadow.camera.far = 650;
keyLight.shadow.bias = -0.0005;
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0x88b4ff, 0.55);
fillLight.position.set(-180, 120, -150);
scene.add(fillLight);

const rimLight = new THREE.DirectionalLight(0x99ccff, 0.35);
rimLight.position.set(-120, 190, -210);
scene.add(rimLight);

const bottomBounceLight = new THREE.DirectionalLight(0x445577, 0.3);
bottomBounceLight.position.set(0, -100, 50);
scene.add(bottomBounceLight);

// --- MATERIALS ---
const chassisMaterial = new THREE.MeshStandardMaterial({
  color: appState.printerColor,
  roughness: 0.45,
  metalness: 0.65,
  transparent: true,
  opacity: appState.chassisOpacity,
  depthWrite: false
});

const railMaterial = new THREE.MeshStandardMaterial({
  color: '#9aa0ac',
  roughness: 0.25,
  metalness: 0.85,
  transparent: true,
  opacity: 0.45,
  depthWrite: false
});

const accentMaterial = new THREE.MeshStandardMaterial({
  color: '#e11d48',
  roughness: 0.42,
  metalness: 0.35,
  transparent: true,
  opacity: appState.chassisOpacity,
  depthWrite: false
});

const darkDetailMaterial = new THREE.MeshStandardMaterial({
  color: '#151821',
  roughness: 0.55,
  metalness: 0.45,
  transparent: true,
  opacity: appState.chassisOpacity,
  depthWrite: false
});

const ledMaterial = new THREE.MeshStandardMaterial({
  color: '#38bdf8',
  emissive: '#38bdf8',
  emissiveIntensity: 0.9,
  roughness: 0.2,
  metalness: 0.1,
  transparent: true,
  opacity: 0.9
});

const heatsinkMaterial = new THREE.MeshStandardMaterial({
  color: '#c0392b',
  metalness: 0.7,
  roughness: 0.3,
  transparent: true,
  opacity: 1.0
});

const moltenTipMaterial = new THREE.MeshBasicMaterial({
  color: appState.filamentColor,
  transparent: true,
  opacity: 0.9
});

const bedMaterial = new THREE.MeshStandardMaterial({
  color: appState.bedColor,
  roughness: 0.65,
  metalness: 0.25
});

const bedNeonMaterial = new THREE.MeshBasicMaterial({
  color: appState.nightEdgeColor,
  transparent: true,
  opacity: 0.0
});

const nozzleMaterial = new THREE.MeshStandardMaterial({
  color: appState.nozzleColor,
  metalness: 0.9,
  roughness: 0.2,
  emissive: appState.nozzleColor,
  emissiveIntensity: 0.15
});

const filamentMaterial = new THREE.MeshStandardMaterial({
  color: appState.filamentColor,
  vertexColors: false,
  roughness: 0.36,
  metalness: 0.08,
  emissive: appState.filamentColor,
  emissiveIntensity: 0.0
});

function syncFilamentMaterialMode() {
  const showMulticolor = currentModelHasEmbeddedColors && use3mfColors;
  if (showMulticolor) {
    filamentMaterial.vertexColors = true;
    filamentMaterial.color.set('#ffffff');
    if (isNightMode) {
      filamentMaterial.emissive.set('#334155');
    }
  } else {
    filamentMaterial.vertexColors = false;
    filamentMaterial.color.set(appState.filamentColor);
    if (isNightMode) {
      filamentMaterial.emissive.set(appState.filamentColor);
    }
  }
  filamentMaterial.needsUpdate = true;
}

// --- PRINTER ASSEMBLY (MODULAR COREXY & BEDSLINGER MODELS) ---
const printerGroup = new THREE.Group();
const frameStructureGroup = new THREE.Group();
printerGroup.add(frameStructureGroup);
scene.add(printerGroup);

let currentKinematics = 'corexy';

const bedAssembly = new THREE.Group();
bedAssembly.position.y = BED_SURFACE_Y;

const bedPlate = new THREE.Mesh(new THREE.BoxGeometry(BED_SIZE, 4, BED_SIZE), bedMaterial);
bedPlate.position.y = -2;
bedPlate.receiveShadow = true;
bedAssembly.add(bedPlate);

const neonEdgesGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(BED_SIZE + 1.5, 4.2, BED_SIZE + 1.5));
const bedNeonOutline = new THREE.LineSegments(neonEdgesGeo, bedNeonMaterial);
bedNeonOutline.position.y = -2;
bedAssembly.add(bedNeonOutline);

let bedGrid = null;

function rebuildBedGrid() {
  if (bedGrid) {
    bedAssembly.remove(bedGrid);
    bedGrid.geometry.dispose();
    bedGrid.material.dispose();
    bedGrid = null;
  }

  if (!appState.showBedGrid) return;

  const primaryColor = new THREE.Color(isNightMode ? appState.nightEdgeColor : appState.bedGridColor);
  const secondaryColor = primaryColor.clone().multiplyScalar(0.55);

  bedGrid = new THREE.GridHelper(BED_SIZE, 16, primaryColor, secondaryColor);
  bedGrid.position.y = 0.2;
  bedAssembly.add(bedGrid);
}

function createBedWatermarkMesh() {
  const wmCanvas = document.createElement('canvas');
  wmCanvas.width = 512;
  wmCanvas.height = 128;
  const ctx = wmCanvas.getContext('2d');

  ctx.clearRect(0, 0, wmCanvas.width, wmCanvas.height);
  ctx.font = '600 44px "Segoe UI", system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillText('Jacataca*', wmCanvas.width - 16, wmCanvas.height / 2);

  const texture = new THREE.CanvasTexture(wmCanvas);
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();

  const wmMat = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity: 0.26,
    color: new THREE.Color('#9aa6bd'),
    depthWrite: false
  });

  const wmGeo = new THREE.PlaneGeometry(54, 13.5);
  wmGeo.rotateX(-Math.PI / 2);

  const mesh = new THREE.Mesh(wmGeo, wmMat);
  mesh.position.set(BED_SIZE / 2 - 31, 0.28, BED_SIZE / 2 - 11);
  return mesh;
}

const bedWatermarkMesh = createBedWatermarkMesh();
bedAssembly.add(bedWatermarkMesh);
printerGroup.add(bedAssembly);

const gantryYAssembly = new THREE.Group();
gantryYAssembly.position.y = BED_SURFACE_Y + 20;
printerGroup.add(gantryYAssembly);

const gantrySideRailsGroup = new THREE.Group();
gantryYAssembly.add(gantrySideRailsGroup);

const gantryBridge = new THREE.Group();
const gantryBridgeRailsGroup = new THREE.Group();
gantryBridge.add(gantryBridgeRailsGroup);
gantryYAssembly.add(gantryBridge);

const toolhead = new THREE.Group();
const toolheadBodyGroup = new THREE.Group();
toolhead.add(toolheadBodyGroup);

const nozzle = new THREE.Mesh(
  new THREE.ConeGeometry(3.2, 7, 16).rotateX(Math.PI),
  nozzleMaterial
);
nozzle.position.y = -16.5;
toolhead.add(nozzle);

const moltenTip = new THREE.Mesh(
  new THREE.SphereGeometry(0.95, 10, 10),
  moltenTipMaterial
);
moltenTip.position.y = -20.0;
moltenTip.visible = false;
toolhead.add(moltenTip);

const nozzleLight = new THREE.PointLight('#ff9933', 2.2, 48);
nozzleLight.position.set(0, -18, 0);
toolhead.add(nozzleLight);

gantryBridge.add(toolhead);

function setPrinterModel(modelId, persist = true) {
  const validId = PRINTER_MODELS[modelId] ? modelId : 'voron';
  appState.printerModel = validId;
  if (typeof printerModelSelect !== 'undefined' && printerModelSelect) {
    printerModelSelect.value = validId;
  }

  const config = buildPrinterAssembly(validId, {
    BED_SIZE,
    BUILD_HEIGHT,
    frameStructureGroup,
    gantrySideRailsGroup,
    gantryBridgeRailsGroup,
    toolheadBodyGroup,
    materials: {
      chassisMaterial,
      railMaterial,
      accentMaterial,
      darkDetailMaterial,
      ledMaterial,
      heatsinkMaterial
    }
  });

  currentKinematics = config.kinematics;
  bedAssembly.position.z = 0;
  gantryBridge.position.z = 0;

  if (typeof chassisOpacitySlider !== 'undefined' && chassisOpacitySlider) {
    setChassisOpacity(appState.chassisOpacity, false);
  }
  if (persist) saveSettings();
}

const ISO_CORNERS = [
  [205, 105, 225],   // Front-Right
  [205, 105, -225],  // Back-Right
  [-205, 105, -225], // Back-Left
  [-205, 105, 225]   // Front-Left
];
let isoCornerIndex = 0;
let lastCameraPreset = null;

function applyCameraPreset(view) {
  const focusY = BED_SURFACE_Y + 38;
  const isoBtn = document.querySelector('#tab-camera button[data-cam="view-iso"]');

  if (view === 'view-front') {
    lastCameraPreset = 'view-front';
    if (isoBtn) isoBtn.textContent = 'Iso';
    controls.target.set(0, focusY, 0);
    camera.position.set(0, focusY + 12, 275);
  } else if (view === 'view-top') {
    lastCameraPreset = 'view-top';
    if (isoBtn) isoBtn.textContent = 'Iso';
    controls.target.set(0, BED_SURFACE_Y + 15, 0);
    camera.position.set(0, BED_SURFACE_Y + 290, 25);
  } else {
    if (lastCameraPreset === 'view-iso') {
      isoCornerIndex = (isoCornerIndex + 1) % ISO_CORNERS.length;
    }
    lastCameraPreset = 'view-iso';
    const [cx, cyOffset, cz] = ISO_CORNERS[isoCornerIndex];
    if (isoBtn) isoBtn.textContent = `Iso ${isoCornerIndex + 1}`;
    controls.target.set(0, focusY, 0);
    camera.position.set(cx, focusY + cyOffset, cz);
    showToast(`Isometric Corner ${isoCornerIndex + 1} / 4`);
  }
  controls.update();
  scheduleCameraSave();
}

function setChassisOpacity(alpha, persist = true) {
  const val = Math.max(0.0, Math.min(1.0, alpha));
  appState.chassisOpacity = val;
  chassisOpacitySlider.value = val;
  chassisOpacityVal.textContent = `${Math.round(val * 100)}%`;

  if (val <= 0.01) {
    frameStructureGroup.visible = false;
    gantrySideRailsGroup.visible = false;
    gantryBridgeRailsGroup.visible = false;
    toolheadBodyGroup.visible = false;
  } else {
    frameStructureGroup.visible = true;
    gantrySideRailsGroup.visible = true;
    gantryBridgeRailsGroup.visible = true;
    toolheadBodyGroup.visible = true;

    const opaqueDepth = val > 0.85;

    chassisMaterial.opacity = val;
    chassisMaterial.depthWrite = opaqueDepth;
    chassisMaterial.needsUpdate = true;

    railMaterial.opacity = Math.min(1.0, val * 1.15);
    railMaterial.depthWrite = opaqueDepth;
    railMaterial.needsUpdate = true;

    accentMaterial.opacity = Math.min(1.0, val * 1.25);
    accentMaterial.depthWrite = val > 0.75;
    accentMaterial.needsUpdate = true;

    darkDetailMaterial.opacity = Math.min(1.0, val * 1.2);
    darkDetailMaterial.depthWrite = val > 0.75;
    darkDetailMaterial.needsUpdate = true;

    heatsinkMaterial.opacity = Math.min(1.0, val * 1.35);
    heatsinkMaterial.depthWrite = val > 0.7;
    heatsinkMaterial.needsUpdate = true;

    ledMaterial.opacity = Math.min(1.0, val * 1.6);
    ledMaterial.needsUpdate = true;
  }

  if (persist) saveSettings();
}

function setNightMode(enabled, persist = true) {
  isNightMode = enabled;
  appState.nightMode = enabled;
  nightModeToggle.checked = enabled;
  nightModeBtn.classList.toggle('night-active', enabled);

  if (enabled) {
    const darkBg = '#050609';
    scene.background.set(darkBg);
    scene.fog.color.set(darkBg);

    ambientLight.intensity = 0.22;
    keyLight.intensity = 1.15;
    keyLight.color.set('#dce8ff');
    fillLight.intensity = 0.45;
    fillLight.color.set('#5588ff');
    rimLight.intensity = 0.95;
    rimLight.color.set('#aaddff');

    bedMaterial.color.set('#0b0d12');
    bedMaterial.roughness = 0.35;
    bedMaterial.metalness = 0.5;
    bedNeonMaterial.color.set(appState.nightEdgeColor);
    bedNeonMaterial.opacity = 0.85;

    bedWatermarkMesh.material.color.set(appState.nightEdgeColor);
    bedWatermarkMesh.material.opacity = 0.36;

    filamentMaterial.roughness = 0.21;
    filamentMaterial.metalness = 0.16;
    filamentMaterial.emissive.set(currentModelHasEmbeddedColors && use3mfColors ? '#334155' : appState.filamentColor);
    filamentMaterial.emissiveIntensity = 0.18;

    nozzleLight.intensity = 5.2;
    nozzleLight.distance = 95;
    nozzleMaterial.emissiveIntensity = 0.65;
  } else {
    scene.background.set(userBgColor);
    scene.fog.color.set(userBgColor);

    ambientLight.intensity = 0.42;
    keyLight.intensity = 1.55;
    keyLight.color.set('#ffffff');
    fillLight.intensity = 0.55;
    fillLight.color.set('#88b4ff');
    rimLight.intensity = 0.35;
    rimLight.color.set('#99ccff');

    bedMaterial.color.set(appState.bedColor);
    bedMaterial.roughness = 0.65;
    bedMaterial.metalness = 0.25;
    bedNeonMaterial.opacity = 0.0;

    bedWatermarkMesh.material.color.set('#9aa6bd');
    bedWatermarkMesh.material.opacity = 0.26;

    filamentMaterial.roughness = 0.36;
    filamentMaterial.metalness = 0.08;
    filamentMaterial.emissiveIntensity = 0.0;

    nozzleLight.intensity = 2.2;
    nozzleLight.distance = 48;
    nozzleMaterial.emissiveIntensity = 0.15;
  }

  rebuildBedGrid();
  if (persist) saveSettings();
}

let printedMesh = null;
const VERTS_PER_SEGMENT = 18;

function appendBeadTriangles(p1, p2, radius, color, outPositions, outColors) {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const dz = p2.z - p1.z;
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-4) return false;

  const nx = -dz / len;
  const nz = dx / len;

  const rW = radius * 1.15;
  const rH = radius * 0.85;

  const a1 = [p1.x, p1.y + rH, p1.z];
  const b1 = [p1.x + nx * rW, p1.y - rH * 0.6, p1.z + nz * rW];
  const c1 = [p1.x - nx * rW, p1.y - rH * 0.6, p1.z - nz * rW];

  const a2 = [p2.x, p2.y + rH, p2.z];
  const b2 = [p2.x + nx * rW, p2.y - rH * 0.6, p2.z + nz * rW];
  const c2 = [p2.x - nx * rW, p2.y - rH * 0.6, p2.z - nz * rW];

  outPositions.push(...a1, ...b1, ...b2, ...a1, ...b2, ...a2);
  outPositions.push(...c1, ...a1, ...a2, ...c1, ...a2, ...c2);
  outPositions.push(...b1, ...c1, ...c2, ...b1, ...c2, ...b2);

  for (let i = 0; i < VERTS_PER_SEGMENT; i++) {
    outColors.push(color.r, color.g, color.b);
  }

  return true;
}

function subdivideSegment(segObj, maxStep = 2.2) {
  const { p1, p2, color } = segObj;
  const dist = p1.distanceTo(p2);
  if (dist <= maxStep) return [segObj];

  const steps = Math.ceil(dist / maxStep);
  const subSegs = [];
  let prev = p1;

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const curr = (i === steps) ? p2 : new THREE.Vector3().lerpVectors(p1, p2, t);
    subSegs.push({ p1: prev, p2: curr, color });
    prev = curr;
  }
  return subSegs;
}

function generateLayerInfill(perimeterSegObjs, sliceY, layerIndex, densityPercent, fallbackColor) {
  if (!isInfillEnabled || densityPercent <= 0 || perimeterSegObjs.length < 3) return [];

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const { p1, p2 } of perimeterSegObjs) {
    minX = Math.min(minX, p1.x, p2.x);
    maxX = Math.max(maxX, p1.x, p2.x);
    minZ = Math.min(minZ, p1.z, p2.z);
    maxZ = Math.max(maxZ, p1.z, p2.z);
  }

  const spacing = THREE.MathUtils.lerp(13.0, 2.2, (densityPercent - 10) / 50);
  const angle = (layerIndex % 2 === 0) ? Math.PI / 4 : -Math.PI / 4;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const diag = Math.hypot(maxX - minX, maxZ - minZ) * 0.55;

  const infillSegs = [];
  const margin = BEAD_RADIUS * 1.4;

  for (let u = -diag; u <= diag; u += spacing) {
    const ox = cx + u * cos;
    const oz = cz + u * sin;
    const dx = -sin;
    const dz = cos;

    const hits = [];
    for (const seg of perimeterSegObjs) {
      const { p1, p2, color } = seg;
      const sx = p2.x - p1.x;
      const sz = p2.z - p1.z;
      const denom = dx * sz - dz * sx;
      if (Math.abs(denom) < 1e-6) continue;

      const t = ((p1.x - ox) * sz - (p1.z - oz) * sx) / denom;
      const s = ((p1.x - ox) * dz - (p1.z - oz) * dx) / denom;

      if (s >= 0 && s < 1) {
        hits.push({ t, color });
      }
    }

    hits.sort((a, b) => a.t - b.t);

    // Deduplicate near-identical t hits (e.g. scanline grazing a shared vertex)
    const cleanHits = [];
    for (let h = 0; h < hits.length; h++) {
      if (cleanHits.length === 0 || Math.abs(hits[h].t - cleanHits[cleanHits.length - 1].t) > 1e-4) {
        cleanHits.push(hits[h]);
      }
    }

    for (let k = 0; k + 1 < cleanHits.length; k += 2) {
      const tStart = cleanHits[k].t + margin;
      const tEnd = cleanHits[k + 1].t - margin;
      if (tEnd - tStart > 1.2) {
        const segColor = cleanHits[k].color || fallbackColor;
        infillSegs.push({
          p1: new THREE.Vector3(ox + tStart * dx, sliceY, oz + tStart * dz),
          p2: new THREE.Vector3(ox + tEnd * dx, sliceY, oz + tEnd * dz),
          color: segColor
        });
      }
    }
  }

  return infillSegs;
}

// --- FAST .3MF PARSER ---
function parse3MFTransformMatrix(transformStr) {
  const mat = new THREE.Matrix4();
  if (!transformStr) return mat;
  const nums = transformStr.trim().split(/\s+/).map(Number);
  if (nums.length === 12) {
    mat.set(
      nums[0], nums[3], nums[6], nums[9],
      nums[1], nums[4], nums[7], nums[10],
      nums[2], nums[5], nums[8], nums[11],
      0,       0,       0,       1
    );
  }
  return mat;
}

function parseHexColor3MF(hexStr) {
  if (!hexStr) return null;
  const clean = hexStr.trim().replace(/^#/, '');
  if (clean.length >= 6) {
    return new THREE.Color('#' + clean.slice(0, 6));
  }
  return null;
}

function parse3MFBuffer(buffer) {
  const files = unzipSync(new Uint8Array(buffer));
  const parser = new DOMParser();

  const slicerPalette = [];
  for (const [path, data] of Object.entries(files)) {
    const lowerPath = path.toLowerCase();
    if (lowerPath.endsWith('project_settings.config') || lowerPath.endsWith('model_settings.config')) {
      try {
        const text = strFromU8(data);
        const jsonMatch = text.match(/"filament_colour"\s*:\s*\[([^\]]+)\]/);
        if (jsonMatch) {
          const hexes = jsonMatch[1].match(/#[0-9a-fA-F]{6}/g);
          if (hexes) hexes.forEach(h => slicerPalette.push(new THREE.Color(h)));
        }
      } catch (e) { /* ignore */ }
    }
  }

  const modelDocs = {};
  for (const [path, data] of Object.entries(files)) {
    if (path.toLowerCase().endsWith('.model')) {
      const normalizedPath = path.replace(/^\/+/, '');
      const xmlText = strFromU8(data);
      modelDocs[normalizedPath] = parser.parseFromString(xmlText, 'application/xml');
    }
  }

  const rootPath = Object.keys(modelDocs).find(p => p.toLowerCase() === '3d/3dmodel.model') || Object.keys(modelDocs)[0];
  if (!rootPath) throw new Error('No .model file found inside .3mf archive');

  const parsedModels = {};
  for (const [docPath, doc] of Object.entries(modelDocs)) {
    const baseMaterials = {};
    const bmNodes = doc.getElementsByTagName('basematerials');
    for (let i = 0; i < bmNodes.length; i++) {
      const bm = bmNodes[i];
      const id = bm.getAttribute('id');
      const list = [];
      const baseNodes = bm.getElementsByTagName('base');
      for (let j = 0; j < baseNodes.length; j++) {
        list.push(parseHexColor3MF(baseNodes[j].getAttribute('displaycolor')));
      }
      baseMaterials[id] = list;
    }

    const colorGroups = {};
    const cgNodes = doc.getElementsByTagName('colorgroup');
    for (let i = 0; i < cgNodes.length; i++) {
      const cg = cgNodes[i];
      const id = cg.getAttribute('id');
      const list = [];
      const cNodes = cg.getElementsByTagName('color');
      for (let j = 0; j < cNodes.length; j++) {
        list.push(parseHexColor3MF(cNodes[j].getAttribute('color')));
      }
      colorGroups[id] = list;
    }

    const objects = {};
    const objNodes = doc.getElementsByTagName('object');
    for (let i = 0; i < objNodes.length; i++) {
      const objEl = objNodes[i];
      const id = objEl.getAttribute('id');
      const pid = objEl.getAttribute('pid');
      const pindex = parseInt(objEl.getAttribute('pindex') || '0', 10);

      let objColor = null;
      if (pid && baseMaterials[pid] && baseMaterials[pid][pindex]) {
        objColor = baseMaterials[pid][pindex];
      } else if (pid && colorGroups[pid] && colorGroups[pid][pindex]) {
        objColor = colorGroups[pid][pindex];
      }

      const meshEl = objEl.getElementsByTagName('mesh')[0];
      let vertCoords = null;
      let tris = [];
      if (meshEl) {
        const vNodes = meshEl.getElementsByTagName('vertex');
        vertCoords = new Float32Array(vNodes.length * 3);
        for (let v = 0; v < vNodes.length; v++) {
          const vEl = vNodes[v];
          vertCoords[v * 3] = parseFloat(vEl.getAttribute('x') || '0');
          vertCoords[v * 3 + 1] = parseFloat(vEl.getAttribute('y') || '0');
          vertCoords[v * 3 + 2] = parseFloat(vEl.getAttribute('z') || '0');
        }

        const tNodes = meshEl.getElementsByTagName('triangle');
        tris = new Array(tNodes.length);
        for (let t = 0; t < tNodes.length; t++) {
          const tEl = tNodes[t];
          const v1 = parseInt(tEl.getAttribute('v1'), 10);
          const v2 = parseInt(tEl.getAttribute('v2'), 10);
          const v3 = parseInt(tEl.getAttribute('v3'), 10);

          const tPid = tEl.getAttribute('pid') || pid;
          const tP1 = parseInt(tEl.getAttribute('p1') || pindex, 10);
          const paintColor = tEl.getAttribute('paint_color');

          let triColor = objColor;
          if (tPid && baseMaterials[tPid] && baseMaterials[tPid][tP1]) {
            triColor = baseMaterials[tPid][tP1];
          } else if (tPid && colorGroups[tPid] && colorGroups[tPid][tP1]) {
            triColor = colorGroups[tPid][tP1];
          } else if (paintColor && slicerPalette.length > 0) {
            const slotIdx = Math.min(slicerPalette.length - 1, Math.max(0, parseInt(paintColor, 16) % slicerPalette.length));
            triColor = slicerPalette[slotIdx];
          }

          tris[t] = { v1, v2, v3, color: triColor };
        }
      }

      const components = [];
      const compNodes = objEl.getElementsByTagName('component');
      for (let c = 0; c < compNodes.length; c++) {
        const comp = compNodes[c];
        const compObjId = comp.getAttribute('objectid');
        const compPathAttr = comp.getAttribute('p:path') || comp.getAttributeNS('http://schemas.microsoft.com/3dmanufacturing/production/2015/06', 'path');
        const targetDocPath = compPathAttr ? compPathAttr.replace(/^\/+/, '') : docPath;
        const matrix = parse3MFTransformMatrix(comp.getAttribute('transform'));
        components.push({ objectId: compObjId, docPath: targetDocPath, matrix });
      }

      objects[id] = { vertCoords, tris, components, objColor };
    }

    parsedModels[docPath] = { objects };
  }

  const rootModel = parsedModels[rootPath];
  const rootDoc = modelDocs[rootPath];
  const buildItems = [];
  const itemNodes = rootDoc.getElementsByTagName('item');
  for (let i = 0; i < itemNodes.length; i++) {
    const item = itemNodes[i];
    const objectId = item.getAttribute('objectid');
    const itemPathAttr = item.getAttribute('p:path') || item.getAttributeNS('http://schemas.microsoft.com/3dmanufacturing/production/2015/06', 'path');
    const targetDocPath = itemPathAttr ? itemPathAttr.replace(/^\/+/, '') : rootPath;
    const matrix = parse3MFTransformMatrix(item.getAttribute('transform'));
    buildItems.push({ objectId, docPath: targetDocPath, matrix });
  }

  if (buildItems.length === 0) {
    Object.keys(rootModel.objects).forEach(id => {
      buildItems.push({ objectId: id, docPath: rootPath, matrix: new THREE.Matrix4() });
    });
  }

  const finalTriangles = [];
  let hasEmbeddedColors = false;
  const baseRotMatrix = new THREE.Matrix4().makeRotationX(-Math.PI / 2);

  function traverseObject(docPath, objectId, parentMatrix, partIdxFallback) {
    const model = parsedModels[docPath];
    if (!model || !model.objects[objectId]) return;
    const obj = model.objects[objectId];

    if (obj.tris.length > 0 && obj.vertCoords) {
      const fullMatrix = new THREE.Matrix4().multiplyMatrices(baseRotMatrix, parentMatrix);
      const e = fullMatrix.elements;
      const vc = obj.vertCoords;
      const vertCount = vc.length / 3;

      const tx = new Float32Array(vertCount);
      const ty = new Float32Array(vertCount);
      const tz = new Float32Array(vertCount);
      for (let v = 0; v < vertCount; v++) {
        const x = vc[v * 3], y = vc[v * 3 + 1], z = vc[v * 3 + 2];
        tx[v] = e[0] * x + e[4] * y + e[8] * z + e[12];
        ty[v] = e[1] * x + e[5] * y + e[9] * z + e[13];
        tz[v] = e[2] * x + e[6] * y + e[10] * z + e[14];
      }

      const fallbackPartColor = slicerPalette[partIdxFallback % Math.max(1, slicerPalette.length)] || null;

      for (let t = 0; t < obj.tris.length; t++) {
        const tri = obj.tris[t];
        const a = new THREE.Vector3(tx[tri.v1], ty[tri.v1], tz[tri.v1]);
        const b = new THREE.Vector3(tx[tri.v2], ty[tri.v2], tz[tri.v2]);
        const c = new THREE.Vector3(tx[tri.v3], ty[tri.v3], tz[tri.v3]);

        let col = tri.color || fallbackPartColor;
        if (col && col.getHex() === 0xffffff && slicerPalette.length === 0) {
          col = null;
        }
        if (col) hasEmbeddedColors = true;

        finalTriangles.push({ a, b, c, color: col });
      }
    }

    obj.components.forEach((comp, idx) => {
      const nextMatrix = new THREE.Matrix4().multiplyMatrices(parentMatrix, comp.matrix);
      traverseObject(comp.docPath, comp.objectId, nextMatrix, partIdxFallback + idx);
    });
  }

  buildItems.forEach((item, idx) => {
    traverseObject(item.docPath, item.objectId, item.matrix, idx);
  });

  if (finalTriangles.length === 0) {
    throw new Error('Parsed 0 triangles from .3mf');
  }

  currentModelTriangles = finalTriangles;
  currentModelHasEmbeddedColors = hasEmbeddedColors;
  updateMulticolorUIState();
  syncFilamentMaterialMode();
  sliceCurrentModel();
}

function extractTrianglesFromGeometry(geometry, defaultRotationX = -Math.PI / 2) {
  const triangles = [];
  const baseRotMatrix = new THREE.Matrix4().makeRotationX(defaultRotationX);
  const posAttr = geometry.attributes.position;
  if (!posAttr) return;

  const isIndexed = geometry.index !== null;
  const triCount = isIndexed ? geometry.index.count / 3 : posAttr.count / 3;
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();

  for (let i = 0; i < triCount; i++) {
    const i0 = isIndexed ? geometry.index.getX(i * 3) : i * 3;
    const i1 = isIndexed ? geometry.index.getX(i * 3 + 1) : i * 3 + 1;
    const i2 = isIndexed ? geometry.index.getX(i * 3 + 2) : i * 3 + 2;

    vA.fromBufferAttribute(posAttr, i0).applyMatrix4(baseRotMatrix);
    vB.fromBufferAttribute(posAttr, i1).applyMatrix4(baseRotMatrix);
    vC.fromBufferAttribute(posAttr, i2).applyMatrix4(baseRotMatrix);

    triangles.push({
      a: vA.clone(),
      b: vB.clone(),
      c: vC.clone(),
      color: null
    });
  }

  currentModelTriangles = triangles;
  currentModelHasEmbeddedColors = false;
  updateMulticolorUIState();
  syncFilamentMaterialMode();
  sliceCurrentModel();
}

function updateMulticolorUIState() {
  const badge = document.getElementById('multicolorBadge');
  const use3mfGroup = document.getElementById('use3mfColorsGroup');
  if (currentModelHasEmbeddedColors) {
    badge.style.display = 'inline-block';
    use3mfGroup.style.display = 'flex';
  } else {
    badge.style.display = 'none';
    use3mfGroup.style.display = 'none';
  }
}

// --- FAST SPATIAL-BUCKET GEOMETRIC SLICER ---
function sliceCurrentModel() {
  if (!currentModelTriangles || currentModelTriangles.length === 0) return;

  const euler = new THREE.Euler(
    THREE.MathUtils.degToRad(appState.rotX),
    THREE.MathUtils.degToRad(appState.rotY),
    THREE.MathUtils.degToRad(appState.rotZ),
    'XYZ'
  );
  const rotQuat = new THREE.Quaternion().setFromEuler(euler);

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  const triCount = currentModelTriangles.length;
  const rotatedTris = new Array(triCount);

  for (let i = 0; i < triCount; i++) {
    const tri = currentModelTriangles[i];
    const a = tri.a.clone().applyQuaternion(rotQuat);
    const b = tri.b.clone().applyQuaternion(rotQuat);
    const c = tri.c.clone().applyQuaternion(rotQuat);

    minX = Math.min(minX, a.x, b.x, c.x);
    maxX = Math.max(maxX, a.x, b.x, c.x);
    minY = Math.min(minY, a.y, b.y, c.y);
    maxY = Math.max(maxY, a.y, b.y, c.y);
    minZ = Math.min(minZ, a.z, b.z, c.z);
    maxZ = Math.max(maxZ, a.z, b.z, c.z);

    rotatedTris[i] = { a, b, c, color: tri.color };
  }

  const sizeX = maxX - minX;
  const sizeY = maxY - minY;
  const sizeZ = maxZ - minZ;
  const maxDim = Math.max(sizeX, sizeY, sizeZ, 1e-4);

  const baseTargetSize = 95;
  const scaleFactor = (baseTargetSize / maxDim) * (appState.modelScale / 100);
  const centerX = (minX + maxX) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;

  const modelHeight = sizeY * scaleFactor;
  const numLayers = Math.max(1, Math.floor(modelHeight / LAYER_HEIGHT));

  const layerBuckets = Array.from({ length: numLayers }, () => []);

  for (let i = 0; i < triCount; i++) {
    const tri = rotatedTris[i];
    const a = new THREE.Vector3(
      (tri.a.x - centerX) * scaleFactor,
      (tri.a.y - minY) * scaleFactor,
      (tri.a.z - centerZ) * scaleFactor
    );
    const b = new THREE.Vector3(
      (tri.b.x - centerX) * scaleFactor,
      (tri.b.y - minY) * scaleFactor,
      (tri.b.z - centerZ) * scaleFactor
    );
    const c = new THREE.Vector3(
      (tri.c.x - centerX) * scaleFactor,
      (tri.c.y - minY) * scaleFactor,
      (tri.c.z - centerZ) * scaleFactor
    );

    const tMinY = Math.min(a.y, b.y, c.y);
    const tMaxY = Math.max(a.y, b.y, c.y);

    const startLayer = Math.max(0, Math.floor(tMinY / LAYER_HEIGHT - 0.5));
    const endLayer = Math.min(numLayers - 1, Math.ceil(tMaxY / LAYER_HEIGHT - 0.5));

    if (startLayer <= endLayer) {
      const scaledTri = { a, b, c, color: tri.color };
      for (let l = startLayer; l <= endLayer; l++) {
        layerBuckets[l].push(scaledTri);
      }
    }
  }

  const positions = [];
  const colors = [];
  toolpathPoints = [];
  layerStartIndices = [];

  const fallbackColor = new THREE.Color(appState.filamentColor);

  for (let l = 0; l < numLayers; l++) {
    const bucket = layerBuckets[l];
    if (bucket.length === 0) continue;

    const sliceY = (l + 0.5) * LAYER_HEIGHT;
    const rawSegObjs = [];

    for (let t = 0; t < bucket.length; t++) {
      const tri = bucket[t];
      const pts = [];
      intersectEdge(tri.a, tri.b, sliceY, pts);
      intersectEdge(tri.b, tri.c, sliceY, pts);
      intersectEdge(tri.c, tri.a, sliceY, pts);

      if (pts.length >= 2) {
        const segColor = tri.color || fallbackColor;
        rawSegObjs.push({ p1: pts[0], p2: pts[1], color: segColor });
      }
    }

    if (rawSegObjs.length === 0) continue;

    const displayLayer = layerStartIndices.length + 1;
    layerStartIndices.push({ layer: displayLayer, segIndex: toolpathPoints.length });

    const orderedPerimeter = orderSegmentObjects(rawSegObjs);
    let subdividedInfill = [];

    if (isInfillEnabled) {
      const rawInfill = generateLayerInfill(rawSegObjs, sliceY, l, infillDensity, fallbackColor);
      if (rawInfill.length > 0) {
        const orderedInfill = orderSegmentObjects(rawInfill);
        for (const seg of orderedInfill) {
          subdividedInfill.push(...subdivideSegment(seg, 2.2));
        }
      }
    }

    const combined = [...orderedPerimeter, ...subdividedInfill];

    for (let k = 0; k < combined.length; k++) {
      const seg = combined[k];
      if (appendBeadTriangles(seg.p1, seg.p2, BEAD_RADIUS, seg.color, positions, colors)) {
        toolpathPoints.push({
          start: seg.p1,
          end: seg.p2,
          layer: displayLayer,
          color: seg.color
        });
      }
    }
  }

  if (printedMesh) {
    bedAssembly.remove(printedMesh);
    printedMesh.geometry.dispose();
  }

  const meshGeo = new THREE.BufferGeometry();
  meshGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  meshGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  meshGeo.computeVertexNormals();
  meshGeo.setDrawRange(0, 0);

  syncFilamentMaterialMode();

  printedMesh = new THREE.Mesh(meshGeo, filamentMaterial);
  printedMesh.castShadow = true;
  printedMesh.receiveShadow = true;
  bedAssembly.add(printedMesh);

  totalSegments = toolpathPoints.length;
  currentSegmentFloat = 0;
  printDirection = 1;
}

function intersectEdge(p1, p2, y, outPts) {
  if ((p1.y <= y && p2.y >= y) || (p2.y <= y && p1.y >= y)) {
    const dy = p2.y - p1.y;
    if (Math.abs(dy) < 1e-6) return;
    const t = (y - p1.y) / dy;
    outPts.push(new THREE.Vector3(
      p1.x + t * (p2.x - p1.x),
      y,
      p1.z + t * (p2.z - p1.z)
    ));
  }
}

function orderSegmentObjects(segObjs) {
  const n = segObjs.length;
  if (n <= 1) return segObjs;

  const result = new Array(n);
  const used = new Uint8Array(n);
  let currentPos = segObjs[0].p1;
  let count = 0;

  // Spatial grid acceleration for dense layers
  const useGrid = n > 64;
  const cellSize = 6.0;
  const invCell = 1 / cellSize;
  let grid = null;

  if (useGrid) {
    grid = new Map();
    const insertPoint = (x, z, idx) => {
      const cx = Math.floor(x * invCell);
      const cz = Math.floor(z * invCell);
      const key = (cx + 10000) * 20001 + (cz + 10000);
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(idx);
    };
    for (let j = 0; j < n; j++) {
      insertPoint(segObjs[j].p1.x, segObjs[j].p1.z, j);
      insertPoint(segObjs[j].p2.x, segObjs[j].p2.z, j);
    }
  }

  for (let i = 0; i < n; i++) {
    let bestIdx = -1;
    let bestDist = Infinity;
    let flip = false;

    const testCandidate = (j) => {
      if (used[j]) return;
      const seg = segObjs[j];
      const dx0 = currentPos.x - seg.p1.x;
      const dz0 = currentPos.z - seg.p1.z;
      const d0 = dx0 * dx0 + dz0 * dz0;
      if (d0 < bestDist) {
        bestDist = d0;
        bestIdx = j;
        flip = false;
      }
      const dx1 = currentPos.x - seg.p2.x;
      const dz1 = currentPos.z - seg.p2.z;
      const d1 = dx1 * dx1 + dz1 * dz1;
      if (d1 < bestDist) {
        bestDist = d1;
        bestIdx = j;
        flip = true;
      }
    };

    if (useGrid) {
      const cx = Math.floor(currentPos.x * invCell);
      const cz = Math.floor(currentPos.z * invCell);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oz = -1; oz <= 1; oz++) {
          const key = (cx + ox + 10000) * 20001 + (cz + oz + 10000);
          const bucket = grid.get(key);
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            testCandidate(bucket[b]);
          }
        }
      }
    }

    if (bestIdx === -1) {
      for (let j = 0; j < n; j++) {
        testCandidate(j);
      }
    }

    if (bestIdx === -1) break;
    used[bestIdx] = 1;
    const chosen = segObjs[bestIdx];
    const seg = flip
      ? { p1: chosen.p2, p2: chosen.p1, color: chosen.color }
      : chosen;
    result[count++] = seg;
    currentPos = seg.p2;
  }

  result.length = count;
  return result;
}

function loadPresetModel(presetId, clearCustomStorage = false, persist = true) {
  const validId = MODEL_PRESETS[presetId] ? presetId : 'torus_knot';
  appState.modelPreset = validId;
  if (typeof modelPresetSelect !== 'undefined' && modelPresetSelect) {
    modelPresetSelect.value = validId;
  }

  const geo = createPresetGeometry(validId);
  extractTrianglesFromGeometry(geo, 0);
  geo.dispose();

  hasLoadedCustomModel = false;
  if (clearCustomStorage) {
    dbSet(MODEL_KEY, null);
  }
  setModelStatus(`Preset: ${MODEL_PRESETS[validId].name}`, false);
  if (persist) saveSettings();
}

function loadDefaultModel() {
  loadPresetModel(appState.modelPreset || 'torus_knot', false, false);
}

// --- .STL & .3MF FILE LOADING + PERSISTENT INDEXEDDB STORAGE ---
const stlLoader = new STLLoader();
const modelInput = document.getElementById('modelInput');
const modelStatusEl = document.getElementById('modelStatus');
let hasLoadedCustomModel = false;

function setModelStatus(text, isError = false) {
  if (!modelStatusEl) return;
  modelStatusEl.textContent = text;
  modelStatusEl.classList.toggle('error', isError);
}

function getBaseFileName(pathStr) {
  return String(pathStr || 'model.stl').split(/[\\/]/).pop();
}

// Wallpaper Engine only whitelists the exact path the user picked, and its docs use
// 'file:///' + value verbatim. Try that first, then a few normalized variants.
function buildFileUrlCandidates(filePath) {
  const raw = String(filePath);
  if (/^(file|https?):\/\//i.test(raw)) return [raw];
  const slashed = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  let decoded = slashed;
  try { decoded = decodeURIComponent(slashed); } catch (e) { /* keep */ }
  const encoded = decoded
    .split('/')
    .map((part, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(part) ? part : encodeURIComponent(part)))
    .join('/');
  const list = [
    'file:///' + raw,
    'file:///' + slashed,
    'file:///' + encodeURI(decoded),
    'file:///' + encoded
  ];
  return [...new Set(list)];
}

function xhrArrayBuffer(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      const ok = (xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300));
      if (ok && xhr.response && xhr.response.byteLength > 0) resolve(xhr.response);
      else reject(new Error(`XHR ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('XHR network error'));
    xhr.send();
  });
}

function fetchArrayBuffer(url) {
  return fetch(url).then(res => {
    if (!res.ok && res.status !== 0) throw new Error(`HTTP ${res.status}`);
    return res.arrayBuffer();
  }).then(buf => {
    if (!buf || buf.byteLength === 0) throw new Error('Empty response');
    return buf;
  });
}

async function fetchLocalArrayBuffer(filePath) {
  const candidates = buildFileUrlCandidates(filePath);
  let lastErr = null;
  for (const url of candidates) {
    // XHR first: CEF in Wallpaper Engine handles file:// more reliably via XHR than fetch
    try { return await xhrArrayBuffer(url); } catch (e) { lastErr = e; }
    try { return await fetchArrayBuffer(url); } catch (e) { lastErr = e; }
  }
  console.error('All file URL candidates failed:', candidates, lastErr);
  throw lastErr || new Error('Could not read file');
}

let toastTimeout = null;
function showToast(text, isError = false) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.className = isError ? 'show error' : 'show';
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => { el.className = ''; }, isError ? 9000 : 3500);
}

function loadModelFromBuffer(buffer, fileName, saveToStorage = true) {
  const cleanName = getBaseFileName(fileName);
  const lowerName = cleanName.toLowerCase();

  try {
    if (lowerName.endsWith('.3mf')) {
      parse3MFBuffer(buffer);
    } else {
      const geometry = stlLoader.parse(buffer);
      extractTrianglesFromGeometry(geometry, -Math.PI / 2);
    }
    hasLoadedCustomModel = true;
    setModelStatus(`Loaded: ${cleanName}`, false);
    showToast(`Loaded: ${cleanName}`);
  } catch (err) {
    console.error('Error loading model:', err);
    setModelStatus(`Error parsing ${cleanName}`, true);
    showToast(`Error parsing ${cleanName}: ${err.message}`, true);
    return;
  }

  if (saveToStorage) {
    dbSet(MODEL_KEY, { name: cleanName, buffer: buffer.slice(0) });
  }
}

if (modelInput) {
  modelInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setModelStatus(`Loading ${file.name}...`, false);
    const reader = new FileReader();
    reader.onload = (ev) => loadModelFromBuffer(ev.target.result, file.name, true);
    reader.onerror = () => {
      setModelStatus(`Failed to read ${file.name}`, true);
      showToast(`Failed to read ${file.name}`, true);
    };
    reader.readAsArrayBuffer(file);
    e.target.value = '';
  });
}



window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer.files[0];
  if (!file) return;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.stl') || lower.endsWith('.3mf')) {
    const reader = new FileReader();
    reader.onload = (ev) => loadModelFromBuffer(ev.target.result, file.name, true);
    reader.readAsArrayBuffer(file);
  }
});

// --- UI TABS, HUD & PANEL TOGGLE ---
const hudEl = document.getElementById('hud');
const showHudToggle = document.getElementById('showHudToggle');
const uiContainer = document.getElementById('ui-container');
const toggleUiBtn = document.getElementById('toggleUiBtn');
const closeUiBtn = document.getElementById('closeUiBtn');

toggleUiBtn.addEventListener('click', () => {
  const isCollapsed = uiContainer.classList.toggle('collapsed');
  toggleUiBtn.classList.toggle('active', !isCollapsed);
});

closeUiBtn.addEventListener('click', () => {
  uiContainer.classList.add('collapsed');
  toggleUiBtn.classList.remove('active');
});

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.getAttribute('data-tab')).classList.add('active');
  });
});

document.querySelectorAll('input[type="color"]').forEach(colorEl => {
  colorEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    window.focus();
  });
  colorEl.addEventListener('click', (e) => {
    e.stopPropagation();
    window.focus();
  });
});

// --- CAMERA LOCK & ANALOG JOYSTICKS ---
const playPauseBtn = document.getElementById('playPauseBtn');
const nightModeBtn = document.getElementById('nightModeBtn');
const lockCameraBtn = document.getElementById('lockCameraBtn');
const cameraControlsWrapper = document.getElementById('camera-controls-wrapper');
const lockCameraToggle = document.getElementById('lockCameraToggle');
const autoRotateGroup = document.getElementById('autoRotateGroup');
const autoRotateToggle = document.getElementById('autoRotateToggle');
const rotateSpeedGroup = document.getElementById('rotateSpeedGroup');

const joyInput = { orbitX: 0, orbitY: 0, panX: 0, panY: 0, zoomVel: 0 };
const joySmooth = { orbitX: 0, orbitY: 0, panX: 0, panY: 0, zoomVel: 0 };

function setupJoystick(baseId, stickId, onMove) {
  const base = document.getElementById(baseId);
  const stick = document.getElementById(stickId);
  const maxRadius = 26;
  let activePointer = null;

  const updateStick = (clientX, clientY) => {
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    let dx = clientX - cx;
    let dy = clientY - cy;
    const dist = Math.hypot(dx, dy);

    if (dist > maxRadius) {
      dx = (dx / dist) * maxRadius;
      dy = (dy / dist) * maxRadius;
    }

    stick.style.transform = `translate(${dx}px, ${dy}px)`;
    onMove(dx / maxRadius, dy / maxRadius);
  };

  const resetStick = () => {
    activePointer = null;
    stick.style.transition = 'transform 0.18s ease-out';
    stick.style.transform = 'translate(0px, 0px)';
    onMove(0, 0);
  };

  base.addEventListener('pointerdown', (e) => {
    if (isCameraLocked) return;
    e.stopPropagation();
    base.setPointerCapture(e.pointerId);
    activePointer = e.pointerId;
    stick.style.transition = 'none';
    updateStick(e.clientX, e.clientY);
  });

  base.addEventListener('pointermove', (e) => {
    if (e.pointerId === activePointer) updateStick(e.clientX, e.clientY);
  });

  base.addEventListener('pointerup', (e) => {
    if (e.pointerId === activePointer) resetStick();
  });

  base.addEventListener('pointercancel', (e) => {
    if (e.pointerId === activePointer) resetStick();
  });
}

setupJoystick('joyOrbit', 'stickOrbit', (nx, ny) => {
  joyInput.orbitX = nx;
  joyInput.orbitY = ny;
});

setupJoystick('joyPan', 'stickPan', (nx, ny) => {
  joyInput.panX = nx;
  joyInput.panY = ny;
});

const zoomInBtn = document.getElementById('zoomInBtn');
const zoomOutBtn = document.getElementById('zoomOutBtn');

zoomInBtn.addEventListener('pointerdown', () => { if (!isCameraLocked) joyInput.zoomVel = -1; });
zoomInBtn.addEventListener('pointerup', () => { joyInput.zoomVel = 0; scheduleCameraSave(); });
zoomInBtn.addEventListener('pointerleave', () => { joyInput.zoomVel = 0; });

zoomOutBtn.addEventListener('pointerdown', () => { if (!isCameraLocked) joyInput.zoomVel = 1; });
zoomOutBtn.addEventListener('pointerup', () => { joyInput.zoomVel = 0; scheduleCameraSave(); });
zoomOutBtn.addEventListener('pointerleave', () => { joyInput.zoomVel = 0; });

document.querySelectorAll('#tab-camera button[data-cam]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (isCameraLocked) return;
    applyCameraPreset(btn.getAttribute('data-cam'));
  });
});

function setCameraLocked(locked, persist = true) {
  isCameraLocked = locked;
  appState.lockCamera = locked;
  controls.enabled = !locked;
  lockCameraToggle.checked = locked;

  if (locked) {
    joyInput.orbitX = joyInput.orbitY = joyInput.panX = joyInput.panY = joyInput.zoomVel = 0;
    lockCameraBtn.textContent = '🔒 Locked';
    lockCameraBtn.classList.add('locked-active');
    cameraControlsWrapper.classList.add('pad-locked');
  } else {
    lockCameraBtn.textContent = '🔓 Free';
    lockCameraBtn.classList.remove('locked-active');
    cameraControlsWrapper.classList.remove('pad-locked');
  }

  controls.autoRotate = autoRotateToggle.checked;
  autoRotateGroup.classList.remove('disabled');
  rotateSpeedGroup.classList.toggle('disabled', !autoRotateToggle.checked);

  if (persist) saveSettings();
}

lockCameraBtn.addEventListener('click', () => setCameraLocked(!isCameraLocked, true));
lockCameraToggle.addEventListener('change', (e) => setCameraLocked(e.target.checked, true));

// --- CUSTOMIZATION & MODEL TRANSFORM CONTROLS ---
const modelPresetSelect = document.getElementById('modelPresetSelect');
const printerModelSelect = document.getElementById('printerModelSelect');
const filamentInput = document.getElementById('filamentColor');
const use3mfColorsToggle = document.getElementById('use3mfColorsToggle');
const infillToggle = document.getElementById('infillToggle');
const infillDensityGroup = document.getElementById('infillDensityGroup');
const infillSlider = document.getElementById('infillSlider');
const infillVal = document.getElementById('infillVal');
const printerInput = document.getElementById('printerColor');
const chassisOpacitySlider = document.getElementById('chassisOpacitySlider');
const chassisOpacityVal = document.getElementById('chassisOpacityVal');
const bedColorInput = document.getElementById('bedColor');
const showBedGridToggle = document.getElementById('showBedGridToggle');
const bedGridColorGroup = document.getElementById('bedGridColorGroup');
const bedGridColorInput = document.getElementById('bedGridColor');
const nozzleColorInput = document.getElementById('nozzleColor');
const nightEdgeColorInput = document.getElementById('nightEdgeColor');
const bgInput = document.getElementById('bgColor');
const speedSlider = document.getElementById('speedSlider');
const speedVal = document.getElementById('speedVal');
const nightModeToggle = document.getElementById('nightModeToggle');
const reverseLoopToggle = document.getElementById('reverseLoopToggle');
const rotateSpeedSlider = document.getElementById('rotateSpeedSlider');
const rotateSpeedVal = document.getElementById('rotateSpeedVal');

const modelScaleSlider = document.getElementById('modelScaleSlider');
const modelScaleVal = document.getElementById('modelScaleVal');
const rotXSlider = document.getElementById('rotXSlider');
const rotXVal = document.getElementById('rotXVal');
const rotYSlider = document.getElementById('rotYSlider');
const rotYVal = document.getElementById('rotYVal');
const rotZSlider = document.getElementById('rotZSlider');
const rotZVal = document.getElementById('rotZVal');

function setShowHud(visible, persist = true) {
  appState.showHud = visible;
  showHudToggle.checked = visible;
  hudEl.classList.toggle('hidden-hud', !visible);
  if (persist) saveSettings();
}

let resliceTimeout = null;
function reslicePreservingProgress() {
  clearTimeout(resliceTimeout);
  if (!currentModelTriangles || currentModelTriangles.length === 0) return;
  const prevProgress = totalSegments > 0 ? currentSegmentFloat / totalSegments : 0;
  sliceCurrentModel();
  currentSegmentFloat = prevProgress * totalSegments;
}

function scheduleReslice(delayMs = 120) {
  clearTimeout(resliceTimeout);
  resliceTimeout = setTimeout(() => {
    reslicePreservingProgress();
  }, delayMs);
}

function setInfillEnabled(enabled, persist = true, shouldSlice = true) {
  isInfillEnabled = enabled;
  appState.enableInfill = enabled;
  infillToggle.checked = enabled;
  infillDensityGroup.classList.toggle('disabled', !enabled);
  if (shouldSlice) reslicePreservingProgress();
  if (persist) saveSettings();
}

function updateSpeed(newSpeed, persist = true) {
  printSpeed = Math.max(0, newSpeed);
  appState.printSpeed = printSpeed;
  if (printSpeed > 0) {
    lastNonZeroSpeed = printSpeed;
    playPauseBtn.textContent = '⏸️ Pause';
  } else {
    playPauseBtn.textContent = '▶️ Resume';
  }
  speedSlider.value = printSpeed;
  speedVal.textContent = `${printSpeed.toFixed(1)}x`;
  if (persist) saveSettings();
}

function setFilamentColorHex(hex, persist = true) {
  appState.filamentColor = hex;
  filamentInput.value = hex;
  syncFilamentMaterialMode();
  if (persist) saveSettings();
}

function setPrinterColorHex(hex, persist = true) {
  appState.printerColor = hex;
  printerInput.value = hex;
  chassisMaterial.color.set(hex);
  if (persist) saveSettings();
}

function setBedColorHex(hex, persist = true) {
  appState.bedColor = hex;
  bedColorInput.value = hex;
  if (!isNightMode) {
    bedMaterial.color.set(hex);
  }
  if (persist) saveSettings();
}

function setShowBedGrid(enabled, persist = true) {
  appState.showBedGrid = enabled;
  showBedGridToggle.checked = enabled;
  bedGridColorGroup.classList.toggle('disabled', !enabled);
  rebuildBedGrid();
  if (persist) saveSettings();
}

function setBedGridColorHex(hex, persist = true) {
  appState.bedGridColor = hex;
  bedGridColorInput.value = hex;
  rebuildBedGrid();
  if (persist) saveSettings();
}

function setNozzleColorHex(hex, persist = true) {
  appState.nozzleColor = hex;
  nozzleColorInput.value = hex;
  nozzleMaterial.color.set(hex);
  nozzleMaterial.emissive.set(hex);
  if (persist) saveSettings();
}

function setNightEdgeColorHex(hex, persist = true) {
  appState.nightEdgeColor = hex;
  nightEdgeColorInput.value = hex;
  bedNeonMaterial.color.set(hex);
  if (isNightMode) {
    bedWatermarkMesh.material.color.set(hex);
    rebuildBedGrid();
  }
  if (persist) saveSettings();
}

function setBgColorHex(hex, persist = true) {
  userBgColor = hex;
  appState.bgColor = hex;
  bgInput.value = hex;
  if (!isNightMode) {
    scene.background.set(userBgColor);
    scene.fog.color.set(userBgColor);
  }
  if (persist) saveSettings();
}

function setReverseLoop(enabled, persist = true) {
  isReverseLoop = enabled;
  appState.reverseLoop = enabled;
  reverseLoopToggle.checked = enabled;
  if (!isReverseLoop) printDirection = 1;
  if (persist) saveSettings();
}

function setAutoRotate(enabled, persist = true) {
  appState.autoRotate = enabled;
  autoRotateToggle.checked = enabled;
  controls.autoRotate = enabled;
  rotateSpeedGroup.classList.toggle('disabled', !enabled);
  if (persist) saveSettings();
}

function setRotateSpeed(val, persist = true) {
  const cleanVal = Math.abs(val) < 0.05 ? 0 : Number(val.toFixed(1));
  appState.rotateSpeed = cleanVal;
  controls.autoRotateSpeed = cleanVal;
  rotateSpeedSlider.value = cleanVal;
  rotateSpeedVal.textContent = cleanVal > 0 ? `+${cleanVal.toFixed(1)}` : cleanVal.toFixed(1);
  if (persist) saveSettings();
}

function updateTransformUI() {
  modelScaleSlider.value = appState.modelScale;
  modelScaleVal.textContent = `${appState.modelScale}%`;
  rotXSlider.value = appState.rotX;
  rotXVal.textContent = `${appState.rotX}°`;
  rotYSlider.value = appState.rotY;
  rotYVal.textContent = `${appState.rotY}°`;
  rotZSlider.value = appState.rotZ;
  rotZVal.textContent = `${appState.rotZ}°`;
}

function wrapAngleDeg(deg) {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  return a === -180 && deg > 0 ? 180 : a;
}

function applyAllSettingsToScene(shouldSlice = false) {
  setPrinterModel(appState.printerModel, false);
  if (modelPresetSelect) {
    modelPresetSelect.value = MODEL_PRESETS[appState.modelPreset] ? appState.modelPreset : 'torus_knot';
  }
  setShowHud(appState.showHud, false);
  use3mfColors = appState.use3mfColors;
  use3mfColorsToggle.checked = appState.use3mfColors;
  setFilamentColorHex(appState.filamentColor, false);
  setPrinterColorHex(appState.printerColor, false);
  setChassisOpacity(appState.chassisOpacity, false);
  setBedColorHex(appState.bedColor, false);
  setShowBedGrid(appState.showBedGrid, false);
  setBedGridColorHex(appState.bedGridColor, false);
  setNozzleColorHex(appState.nozzleColor, false);
  setNightEdgeColorHex(appState.nightEdgeColor, false);
  setBgColorHex(appState.bgColor, false);
  infillDensity = appState.infillDensity;
  infillSlider.value = appState.infillDensity;
  infillVal.textContent = `${appState.infillDensity}%`;
  setInfillEnabled(appState.enableInfill, false, shouldSlice);
  updateSpeed(appState.printSpeed, false);
  setNightMode(appState.nightMode, false);
  setReverseLoop(appState.reverseLoop, false);
  setAutoRotate(appState.autoRotate, false);
  setRotateSpeed(appState.rotateSpeed, false);
  setCameraLocked(appState.lockCamera, false);
  updateTransformUI();

  if (Array.isArray(appState.camPos) && appState.camPos.length === 3) {
    camera.position.set(appState.camPos[0], appState.camPos[1], appState.camPos[2]);
  }
  if (Array.isArray(appState.camTarget) && appState.camTarget.length === 3) {
    controls.target.set(appState.camTarget[0], appState.camTarget[1], appState.camTarget[2]);
  }
  controls.update();
}

applyAllSettingsToScene(false);

(async function bootFromDiskStorage() {
  const dbSettings = await dbGet(SETTINGS_KEY);
  if (dbSettings && !localStorage.getItem(SETTINGS_KEY)) {
    appState = { ...defaultSettings, ...dbSettings };
    applyAllSettingsToScene(false);
    saveSettings();
  }

  const savedModel = await dbGet(MODEL_KEY);
  if (savedModel && savedModel.buffer) {
    loadModelFromBuffer(savedModel.buffer, savedModel.name || 'model.stl', false);
  } else if (!hasLoadedCustomModel) {
    loadDefaultModel();
  }
})();

modelPresetSelect.addEventListener('change', (e) => {
  loadPresetModel(e.target.value, true, true);
  showToast(`Preset: ${MODEL_PRESETS[appState.modelPreset].name}`);
});
printerModelSelect.addEventListener('change', (e) => setPrinterModel(e.target.value, true));
showHudToggle.addEventListener('change', (e) => setShowHud(e.target.checked, true));

playPauseBtn.addEventListener('click', () => {
  if (printSpeed > 0) {
    updateSpeed(0, true);
  } else {
    updateSpeed(lastNonZeroSpeed || 1.0, true);
  }
});

nightModeBtn.addEventListener('click', () => setNightMode(!isNightMode, true));
nightModeToggle.addEventListener('change', (e) => setNightMode(e.target.checked, true));
reverseLoopToggle.addEventListener('change', (e) => setReverseLoop(e.target.checked, true));
filamentInput.addEventListener('input', (e) => setFilamentColorHex(e.target.value, true));

use3mfColorsToggle.addEventListener('change', (e) => {
  use3mfColors = e.target.checked;
  appState.use3mfColors = use3mfColors;
  syncFilamentMaterialMode();
  saveSettings();
});

infillToggle.addEventListener('change', (e) => setInfillEnabled(e.target.checked, true, true));

infillSlider.addEventListener('input', (e) => {
  infillDensity = parseInt(e.target.value, 10);
  appState.infillDensity = infillDensity;
  infillVal.textContent = `${infillDensity}%`;
  if (isInfillEnabled) {
    scheduleReslice(120);
  }
  saveSettings();
});
infillSlider.addEventListener('change', () => {
  if (isInfillEnabled) reslicePreservingProgress();
});

printerInput.addEventListener('input', (e) => setPrinterColorHex(e.target.value, true));
chassisOpacitySlider.addEventListener('input', (e) => setChassisOpacity(parseFloat(e.target.value), true));
bedColorInput.addEventListener('input', (e) => setBedColorHex(e.target.value, true));
showBedGridToggle.addEventListener('change', (e) => setShowBedGrid(e.target.checked, true));
bedGridColorInput.addEventListener('input', (e) => setBedGridColorHex(e.target.value, true));
nozzleColorInput.addEventListener('input', (e) => setNozzleColorHex(e.target.value, true));
nightEdgeColorInput.addEventListener('input', (e) => setNightEdgeColorHex(e.target.value, true));
bgInput.addEventListener('input', (e) => setBgColorHex(e.target.value, true));
speedSlider.addEventListener('input', (e) => updateSpeed(parseFloat(e.target.value), true));
autoRotateToggle.addEventListener('change', (e) => setAutoRotate(e.target.checked, true));
rotateSpeedSlider.addEventListener('input', (e) => setRotateSpeed(parseFloat(e.target.value), true));

modelScaleSlider.addEventListener('input', (e) => {
  appState.modelScale = parseInt(e.target.value, 10);
  updateTransformUI();
  scheduleReslice(120);
  saveSettings();
});
modelScaleSlider.addEventListener('change', reslicePreservingProgress);

rotXSlider.addEventListener('input', (e) => {
  appState.rotX = parseInt(e.target.value, 10);
  updateTransformUI();
  scheduleReslice(120);
  saveSettings();
});
rotXSlider.addEventListener('change', reslicePreservingProgress);

rotYSlider.addEventListener('input', (e) => {
  appState.rotY = parseInt(e.target.value, 10);
  updateTransformUI();
  scheduleReslice(120);
  saveSettings();
});
rotYSlider.addEventListener('change', reslicePreservingProgress);

rotZSlider.addEventListener('input', (e) => {
  appState.rotZ = parseInt(e.target.value, 10);
  updateTransformUI();
  scheduleReslice(120);
  saveSettings();
});
rotZSlider.addEventListener('change', reslicePreservingProgress);

document.getElementById('rotX90Btn').addEventListener('click', () => {
  appState.rotX = wrapAngleDeg(appState.rotX + 90);
  updateTransformUI();
  reslicePreservingProgress();
  saveSettings();
});

document.getElementById('rotZ90Btn').addEventListener('click', () => {
  appState.rotZ = wrapAngleDeg(appState.rotZ + 90);
  updateTransformUI();
  reslicePreservingProgress();
  saveSettings();
});

document.getElementById('resetTransformBtn').addEventListener('click', () => {
  appState.modelScale = 100;
  appState.rotX = 0;
  appState.rotY = 0;
  appState.rotZ = 0;
  updateTransformUI();
  reslicePreservingProgress();
  saveSettings();
});

// --- WALLPAPER ENGINE INTEGRATION ---
function weColorToHex(weColorString) {
  const rgb = weColorString.split(' ').map(Number);
  return '#' + new THREE.Color(rgb[0], rgb[1], rgb[2]).getHexString();
}

function didWEPropChange(propName, newVal) {
  const serialized = JSON.stringify(newVal);
  if (lastWEProps[propName] === undefined) {
    lastWEProps[propName] = serialized;
    try { localStorage.setItem(WE_LAST_PROPS_KEY, JSON.stringify(lastWEProps)); } catch (e) { /* ignore */ }
    // On a fresh install without local web-UI settings, apply Wallpaper Engine's initial property values
    return !hasSavedLocalSettings;
  }
  if (lastWEProps[propName] !== serialized) {
    lastWEProps[propName] = serialized;
    try { localStorage.setItem(WE_LAST_PROPS_KEY, JSON.stringify(lastWEProps)); } catch (e) { /* ignore */ }
    return true;
  }
  return false;
}

window.wallpaperPropertyListener = {
  applyUserProperties: function (properties) {
    if (properties.showwebmenu !== undefined) {
      const show = properties.showwebmenu.value;
      toggleUiBtn.classList.toggle('hidden-completely', !show);
      if (!show) {
        uiContainer.classList.add('collapsed');
        toggleUiBtn.classList.remove('active');
      }
    }

    if (properties.modelpreset !== undefined && didWEPropChange('modelpreset', properties.modelpreset.value)) {
      loadPresetModel(properties.modelpreset.value, true, true);
      showToast(`Preset: ${MODEL_PRESETS[appState.modelPreset].name}`);
    }

    if (properties.printermodel !== undefined && didWEPropChange('printermodel', properties.printermodel.value)) {
      setPrinterModel(properties.printermodel.value, true);
    }

    if (properties.showhud !== undefined && didWEPropChange('showhud', properties.showhud.value)) {
      setShowHud(properties.showhud.value, true);
    }

    if (properties.modelfile !== undefined) {
      const filePath = properties.modelfile.value || '';
      const serializedPath = JSON.stringify(filePath);
      // Retry every session if a path is set (a previous failed attempt must not block it forever)
      if (filePath || lastWEProps.modelfile !== serializedPath) {
        const hadPrev = lastWEProps.modelfile !== undefined && lastWEProps.modelfile !== '""';
        lastWEProps.modelfile = serializedPath;
        try { localStorage.setItem(WE_LAST_PROPS_KEY, JSON.stringify(lastWEProps)); } catch (e) { /* ignore */ }

        if (filePath) {
          setModelStatus(`Loading ${getBaseFileName(filePath)}...`, false);
          fetchLocalArrayBuffer(filePath)
            .then(buf => loadModelFromBuffer(buf, filePath, true))
            .catch(err => {
              console.error('Error loading WE model file:', err);
              setModelStatus(`Error reading ${getBaseFileName(filePath)}`, true);
              showToast(`Could not read ${getBaseFileName(filePath)} (${err.message}). Path: ${filePath}`, true);
            });
        } else if (hadPrev) {
          hasLoadedCustomModel = false;
          dbSet(MODEL_KEY, null);
          loadDefaultModel();
          setModelStatus('Default: Torus Knot', false);
        }
      }
    }

    if (properties.nightmode !== undefined && didWEPropChange('nightmode', properties.nightmode.value)) {
      setNightMode(properties.nightmode.value, true);
    }
    if (properties.nightedgecolor && didWEPropChange('nightedgecolor', properties.nightedgecolor.value)) {
      setNightEdgeColorHex(weColorToHex(properties.nightedgecolor.value), true);
    }
    if (properties.reverseloop !== undefined && didWEPropChange('reverseloop', properties.reverseloop.value)) {
      setReverseLoop(properties.reverseloop.value, true);
    }
    if (properties.lockcamera !== undefined && didWEPropChange('lockcamera', properties.lockcamera.value)) {
      setCameraLocked(properties.lockcamera.value, true);
    }
    if (properties.filamentcolor && didWEPropChange('filamentcolor', properties.filamentcolor.value)) {
      setFilamentColorHex(weColorToHex(properties.filamentcolor.value), true);
    }
    if (properties.use3mfcolors !== undefined && didWEPropChange('use3mfcolors', properties.use3mfcolors.value)) {
      use3mfColors = properties.use3mfcolors.value;
      appState.use3mfColors = use3mfColors;
      use3mfColorsToggle.checked = use3mfColors;
      syncFilamentMaterialMode();
      saveSettings();
    }
    if (properties.enableinfill !== undefined && didWEPropChange('enableinfill', properties.enableinfill.value)) {
      setInfillEnabled(properties.enableinfill.value, true, true);
    }
    if (properties.infilldensity !== undefined && didWEPropChange('infilldensity', properties.infilldensity.value)) {
      infillDensity = properties.infilldensity.value;
      appState.infillDensity = infillDensity;
      infillSlider.value = infillDensity;
      infillVal.textContent = `${infillDensity}%`;
      if (isInfillEnabled) reslicePreservingProgress();
      saveSettings();
    }
    if (properties.printercolor && didWEPropChange('printercolor', properties.printercolor.value)) {
      setPrinterColorHex(weColorToHex(properties.printercolor.value), true);
    }
    if (properties.chassisopacity !== undefined && didWEPropChange('chassisopacity', properties.chassisopacity.value)) {
      setChassisOpacity(properties.chassisopacity.value, true);
    }
    if (properties.bedcolor && didWEPropChange('bedcolor', properties.bedcolor.value)) {
      setBedColorHex(weColorToHex(properties.bedcolor.value), true);
    }
    if (properties.showbedgrid !== undefined && didWEPropChange('showbedgrid', properties.showbedgrid.value)) {
      setShowBedGrid(properties.showbedgrid.value, true);
    }
    if (properties.bedgridcolor && didWEPropChange('bedgridcolor', properties.bedgridcolor.value)) {
      setBedGridColorHex(weColorToHex(properties.bedgridcolor.value), true);
    }
    if (properties.nozzlecolor && didWEPropChange('nozzlecolor', properties.nozzlecolor.value)) {
      setNozzleColorHex(weColorToHex(properties.nozzlecolor.value), true);
    }
    if (properties.bgcolor && didWEPropChange('bgcolor', properties.bgcolor.value)) {
      setBgColorHex(weColorToHex(properties.bgcolor.value), true);
    }
    if (properties.printspeed !== undefined && didWEPropChange('printspeed', properties.printspeed.value)) {
      updateSpeed(properties.printspeed.value, true);
    }
    if (properties.autorotate !== undefined && didWEPropChange('autorotate', properties.autorotate.value)) {
      setAutoRotate(properties.autorotate.value, true);
    }
    if (properties.rotatespeed !== undefined && didWEPropChange('rotatespeed', properties.rotatespeed.value)) {
      setRotateSpeed(properties.rotatespeed.value, true);
    }
  }
};

window.addEventListener('beforeunload', saveSettings);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveSettings();
});

// --- ANIMATION LOOP ---
const layerInfoEl = document.getElementById('layerInfo');
const progressInfoEl = document.getElementById('progressInfo');

const clock = new THREE.Clock();
let elapsedTime = 0;

// Reusable scratch objects (zero per-frame allocations)
const _joyOffset = new THREE.Vector3();
const _joySpherical = new THREE.Spherical();
const _joyForward = new THREE.Vector3();
const _joyRight = new THREE.Vector3();
const _joyUp = new THREE.Vector3();

let lastHudLayer = -1;
let lastHudTotalLayers = -1;
let lastHudPct = -1;
let lastHudDir = 0;

function applySmoothJoystickCamera(dt) {
  if (isCameraLocked) return;

  const smoothFactor = 1 - Math.exp(-10 * dt);
  joySmooth.orbitX += (joyInput.orbitX - joySmooth.orbitX) * smoothFactor;
  joySmooth.orbitY += (joyInput.orbitY - joySmooth.orbitY) * smoothFactor;
  joySmooth.panX += (joyInput.panX - joySmooth.panX) * smoothFactor;
  joySmooth.panY += (joyInput.panY - joySmooth.panY) * smoothFactor;
  joySmooth.zoomVel += (joyInput.zoomVel - joySmooth.zoomVel) * smoothFactor;

  const hasMotion =
    Math.abs(joySmooth.orbitX) > 0.002 ||
    Math.abs(joySmooth.orbitY) > 0.002 ||
    Math.abs(joySmooth.panX) > 0.002 ||
    Math.abs(joySmooth.panY) > 0.002 ||
    Math.abs(joySmooth.zoomVel) > 0.002;

  if (!hasMotion) return;

  _joyOffset.subVectors(camera.position, controls.target);
  _joySpherical.setFromVector3(_joyOffset);

  _joySpherical.theta -= joySmooth.orbitX * 1.6 * dt;
  _joySpherical.phi = THREE.MathUtils.clamp(_joySpherical.phi + joySmooth.orbitY * 1.4 * dt, 0.15, Math.PI - 0.15);

  _joySpherical.radius = THREE.MathUtils.clamp(
    _joySpherical.radius * (1 + joySmooth.zoomVel * 1.1 * dt),
    controls.minDistance,
    controls.maxDistance
  );

  _joyOffset.setFromSpherical(_joySpherical);
  camera.position.copy(controls.target).add(_joyOffset);

  camera.getWorldDirection(_joyForward);
  _joyRight.crossVectors(_joyForward, camera.up).normalize();
  _joyUp.crossVectors(_joyRight, _joyForward).normalize();

  const panSpeed = 140 * dt;
  controls.target.addScaledVector(_joyRight, joySmooth.panX * panSpeed);
  camera.position.addScaledVector(_joyRight, joySmooth.panX * panSpeed);

  controls.target.addScaledVector(_joyUp, -joySmooth.panY * panSpeed);
  camera.position.addScaledVector(_joyUp, -joySmooth.panY * panSpeed);
  scheduleCameraSave();
}

function animate() {
  requestAnimationFrame(animate);

  const dt = Math.min(clock.getDelta(), 0.1);
  elapsedTime += dt;

  if (totalSegments > 0 && printedMesh) {
    if (printSpeed > 0) {
      const segmentsPerSecond = Math.max(45, totalSegments * 0.035) * printSpeed;
      currentSegmentFloat += segmentsPerSecond * dt * printDirection;

      if (currentSegmentFloat >= totalSegments) {
        if (isReverseLoop) {
          currentSegmentFloat = totalSegments - 0.001;
          printDirection = -1;
        } else {
          currentSegmentFloat = 0;
          printDirection = 1;
        }
      } else if (currentSegmentFloat < 0) {
        currentSegmentFloat = 0;
        printDirection = 1;
      }
    }

    const segIdx = Math.max(0, Math.min(totalSegments - 1, Math.floor(currentSegmentFloat)));
    const frac = currentSegmentFloat - segIdx;
    const currentSeg = toolpathPoints[segIdx];

    printedMesh.geometry.setDrawRange(0, (segIdx + 1) * VERTS_PER_SEGMENT);

    const tipX = THREE.MathUtils.lerp(currentSeg.start.x, currentSeg.end.x, frac);
    const tipY = currentSeg.start.y;
    const tipZ = THREE.MathUtils.lerp(currentSeg.start.z, currentSeg.end.z, frac);

    if (currentKinematics === 'bedslinger') {
      bedAssembly.position.z = -tipZ;
      gantryBridge.position.z = 0;
    } else {
      bedAssembly.position.z = 0;
      gantryBridge.position.z = tipZ;
    }

    toolhead.position.x = tipX;
    gantryYAssembly.position.y = BED_SURFACE_Y + tipY + 20;

    // Subtle molten filament bead at nozzle tip when printing
    if (printSpeed > 0) {
      moltenTip.visible = true;
      const pulse = 0.88 + Math.sin(elapsedTime * 22) * 0.18;
      moltenTip.scale.setScalar(pulse);
      if (currentModelHasEmbeddedColors && use3mfColors && currentSeg.color) {
        moltenTipMaterial.color.copy(currentSeg.color);
      } else {
        moltenTipMaterial.color.set(appState.filamentColor);
      }
    } else {
      moltenTip.visible = false;
    }

    const totalLayers = layerStartIndices.length;
    const pct = Math.floor((segIdx / totalSegments) * 100);
    if (
      currentSeg.layer !== lastHudLayer ||
      totalLayers !== lastHudTotalLayers ||
      printDirection !== lastHudDir
    ) {
      lastHudLayer = currentSeg.layer;
      lastHudTotalLayers = totalLayers;
      lastHudDir = printDirection;
      const dirSymbol = printDirection === -1 ? ' ⏪' : '';
      layerInfoEl.textContent = `Layer: ${currentSeg.layer} / ${totalLayers}${dirSymbol}`;
    }
    if (pct !== lastHudPct) {
      lastHudPct = pct;
      progressInfoEl.textContent = `${pct}%`;
    }
  }

  applySmoothJoystickCamera(dt);
  controls.update();
  renderer.render(scene, camera);
}

animate();

// --- RESPONSIVE ---
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});
