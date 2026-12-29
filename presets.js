import * as THREE from 'three';

export const MODEL_PRESETS = {
  torus_knot: { id: 'torus_knot', name: 'Torus Knot' },
  spiral_vase: { id: 'spiral_vase', name: 'Twisted Spiral Vase' },
  spur_gear: { id: 'spur_gear', name: 'Mechanical Spur Gear' },
  rocket: { id: 'rocket', name: 'Retro Rocket' },
  calibration_cube: { id: 'calibration_cube', name: 'Hollow Calibration Cube' },
  crystal_tower: { id: 'crystal_tower', name: 'Twisted Crystal Tower' }
};

function mergeGeometriesSimple(geos) {
  let totalVerts = 0;
  const nonIndexed = geos.map(g => {
    const ni = g.index ? g.toNonIndexed() : g;
    totalVerts += ni.attributes.position.count;
    return ni;
  });

  const positions = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const g of nonIndexed) {
    const arr = g.attributes.position.array;
    positions.set(arr, offset);
    offset += arr.length;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return merged;
}

function buildSpiralVase() {
  const height = 80;
  const radialSegs = 48;
  const heightSegs = 48;
  const geo = new THREE.CylinderGeometry(20, 18, height, radialSegs, heightSegs, false);
  const pos = geo.attributes.position;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r < 1e-4) continue;

    const t = (y + height / 2) / height; // 0 bottom -> 1 top
    const angle = Math.atan2(z, x);
    // Graceful vase profile + 8 helical flutes
    const profile = 0.72 + 0.36 * Math.sin(t * Math.PI * 0.92 + 0.2) - 0.14 * Math.sin(t * Math.PI * 2);
    const flutes = 1 + 0.11 * Math.sin(angle * 8 + t * Math.PI * 3.5);
    const newR = r * profile * flutes;

    pos.setX(i, Math.cos(angle) * newR);
    pos.setZ(i, Math.sin(angle) * newR);
  }

  pos.needsUpdate = true;
  return geo;
}

function buildSpurGear() {
  const teeth = 14;
  const outerR = 36;
  const rootR = 29;
  const boreR = 10;

  const shape = new THREE.Shape();
  const step = (Math.PI * 2) / teeth;

  for (let i = 0; i < teeth; i++) {
    const a0 = i * step;
    const a1 = a0 + step * 0.22;
    const a2 = a0 + step * 0.34;
    const a3 = a0 + step * 0.66;
    const a4 = a0 + step * 0.78;

    const p0x = Math.cos(a0) * rootR, p0y = Math.sin(a0) * rootR;
    if (i === 0) shape.moveTo(p0x, p0y);
    else shape.lineTo(p0x, p0y);

    shape.lineTo(Math.cos(a1) * rootR, Math.sin(a1) * rootR);
    shape.lineTo(Math.cos(a2) * outerR, Math.sin(a2) * outerR);
    shape.lineTo(Math.cos(a3) * outerR, Math.sin(a3) * outerR);
    shape.lineTo(Math.cos(a4) * rootR, Math.sin(a4) * rootR);
  }
  shape.closePath();

  // Center bore hole
  const hole = new THREE.Path();
  hole.absarc(0, 0, boreR, 0, Math.PI * 2, true);
  shape.holes.push(hole);

  // 4 lightening holes around the hub
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const lh = new THREE.Path();
    lh.absarc(Math.cos(a) * 19.5, Math.sin(a) * 19.5, 4.2, 0, Math.PI * 2, true);
    shape.holes.push(lh);
  }

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 16,
    bevelEnabled: true,
    bevelThickness: 1.5,
    bevelSize: 1.0,
    bevelSegments: 2
  });
  geo.rotateX(-Math.PI / 2);
  return geo;
}

function buildRocket() {
  const parts = [];

  // Main fuselage (lathe profile)
  const pts = [
    new THREE.Vector2(0.01, 0),
    new THREE.Vector2(10, 0),
    new THREE.Vector2(13, 6),
    new THREE.Vector2(15, 22),
    new THREE.Vector2(14, 44),
    new THREE.Vector2(10, 62),
    new THREE.Vector2(4, 74),
    new THREE.Vector2(0.01, 82)
  ];
  const body = new THREE.LatheGeometry(pts, 28);
  parts.push(body);

  // 3 swept tail fins
  const finShape = new THREE.Shape();
  finShape.moveTo(0, 0);
  finShape.lineTo(15, 0);
  finShape.lineTo(13, 10);
  finShape.lineTo(0, 26);
  finShape.closePath();

  for (let i = 0; i < 3; i++) {
    const fin = new THREE.ExtrudeGeometry(finShape, {
      depth: 3.2,
      bevelEnabled: false
    });
    fin.translate(10, 0, -1.6);
    fin.rotateY((i * Math.PI * 2) / 3);
    parts.push(fin);
  }

  return mergeGeometriesSimple(parts);
}

function buildCalibrationCube() {
  // Hollow-framed calibration cube (classic 3D printing torture/calibration look)
  const parts = [];
  const size = 44;
  const bar = 9;
  const half = size / 2 - bar / 2;

  // 4 vertical corner pillars
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const p = new THREE.BoxGeometry(bar, size, bar);
      p.translate(sx * half, size / 2, sz * half);
      parts.push(p);
    }
  }
  // Top and bottom frame edges
  for (const y of [bar / 2, size - bar / 2]) {
    for (const s of [-1, 1]) {
      const bx = new THREE.BoxGeometry(size, bar, bar);
      bx.translate(0, y, s * half);
      parts.push(bx);

      const bz = new THREE.BoxGeometry(bar, bar, size);
      bz.translate(s * half, y, 0);
      parts.push(bz);
    }
  }
  // Solid inner core pedestal + center sphere
  const base = new THREE.BoxGeometry(size - 2, bar, size - 2);
  base.translate(0, bar / 2, 0);
  parts.push(base);

  const core = new THREE.OctahedronGeometry(13, 1);
  core.translate(0, size / 2, 0);
  parts.push(core);

  return mergeGeometriesSimple(parts);
}

function buildCrystalTower() {
  const height = 84;
  const sides = 6;
  const heightSegs = 28;
  const geo = new THREE.CylinderGeometry(14, 24, height, sides, heightSegs, false);
  const pos = geo.attributes.position;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r < 1e-4) continue;

    const t = (y + height / 2) / height;
    const twist = t * Math.PI * 1.15;
    const cos = Math.cos(twist);
    const sin = Math.sin(twist);
    const taper = 1 - 0.18 * Math.sin(t * Math.PI);

    pos.setX(i, (x * cos - z * sin) * taper);
    pos.setZ(i, (x * sin + z * cos) * taper);
  }

  pos.needsUpdate = true;
  return geo;
}

export function createPresetGeometry(presetId) {
  switch (presetId) {
    case 'spiral_vase':
      return buildSpiralVase();
    case 'spur_gear':
      return buildSpurGear();
    case 'rocket':
      return buildRocket();
    case 'calibration_cube':
      return buildCalibrationCube();
    case 'crystal_tower':
      return buildCrystalTower();
    case 'torus_knot':
    default:
      return new THREE.TorusKnotGeometry(28, 9, 120, 20, 2, 3);
  }
}
