import * as THREE from 'three';

export const PRINTER_MODELS = {
  voron: {
    id: 'voron',
    name: 'Voron 2.4',
    kinematics: 'corexy',
    accentColor: '#e11d48',
    ledColor: '#38bdf8'
  },
  bambu: {
    id: 'bambu',
    name: 'Bambu Lab X1C',
    kinematics: 'corexy',
    accentColor: '#94a3b8',
    ledColor: '#22c55e'
  },
  prusa: {
    id: 'prusa',
    name: 'Prusa MK4',
    kinematics: 'bedslinger',
    accentColor: '#ff6600',
    ledColor: '#ff8533'
  },
  ender3: {
    id: 'ender3',
    name: 'Creality Ender 3',
    kinematics: 'bedslinger',
    accentColor: '#0ea5e9',
    ledColor: '#38bdf8'
  }
};

function clearGroup(group) {
  while (group.children.length > 0) {
    const child = group.children[0];
    group.remove(child);
    if (child.isGroup) {
      clearGroup(child);
    } else if (child.geometry) {
      child.geometry.dispose();
    }
  }
}

function addBox(parent, w, h, d, material, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  if (rx || ry || rz) mesh.rotation.set(rx, ry, rz);
  parent.add(mesh);
  return mesh;
}

function addCyl(parent, rt, rb, h, segs, material, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, segs), material);
  mesh.position.set(x, y, z);
  if (rx || ry || rz) mesh.rotation.set(rx, ry, rz);
  parent.add(mesh);
  return mesh;
}

export function buildPrinterAssembly(modelId, ctx) {
  const config = PRINTER_MODELS[modelId] || PRINTER_MODELS.voron;
  const {
    BED_SIZE,
    BUILD_HEIGHT,
    frameStructureGroup,
    gantrySideRailsGroup,
    gantryBridgeRailsGroup,
    toolheadBodyGroup,
    materials
  } = ctx;

  clearGroup(frameStructureGroup);
  clearGroup(gantrySideRailsGroup);
  clearGroup(gantryBridgeRailsGroup);
  clearGroup(toolheadBodyGroup);

  const { chassisMaterial, railMaterial, accentMaterial, darkDetailMaterial, ledMaterial, heatsinkMaterial } = materials;

  accentMaterial.color.set(config.accentColor);
  ledMaterial.color.set(config.ledColor);
  ledMaterial.emissive.set(config.ledColor);

  const frameW = BED_SIZE + 54;
  const frameH = BUILD_HEIGHT + 62;

  if (config.id === 'voron') {
    buildVoron24(frameW, frameH, BED_SIZE, frameStructureGroup, gantrySideRailsGroup, gantryBridgeRailsGroup, toolheadBodyGroup, materials);
  } else if (config.id === 'bambu') {
    buildBambuX1C(frameW, frameH, BED_SIZE, frameStructureGroup, gantrySideRailsGroup, gantryBridgeRailsGroup, toolheadBodyGroup, materials);
  } else if (config.id === 'prusa') {
    buildPrusaMK4(frameW, frameH, BED_SIZE, frameStructureGroup, gantrySideRailsGroup, gantryBridgeRailsGroup, toolheadBodyGroup, materials);
  } else {
    buildEnder3(frameW, frameH, BED_SIZE, frameStructureGroup, gantrySideRailsGroup, gantryBridgeRailsGroup, toolheadBodyGroup, materials);
  }

  return config;
}

// ============================================================
// 1. VORON 2.4 (CoreXY + StealthBurner)
// ============================================================
function buildVoron24(frameW, frameH, BED_SIZE, frameGroup, sideRailsGroup, bridgeRailsGroup, toolheadGroup, mat) {
  const { chassisMaterial, railMaterial, accentMaterial, darkDetailMaterial, ledMaterial, heatsinkMaterial } = mat;
  const pillarSize = 9;
  const halfW = frameW / 2;

  // 4 corner 2020 pillars + red corner Z-drive blocks
  const corners = [
    [-halfW, -halfW],
    [halfW, -halfW],
    [-halfW, halfW],
    [halfW, halfW]
  ];
  corners.forEach(([x, z]) => {
    addBox(frameGroup, pillarSize, frameH, pillarSize, chassisMaterial, x, frameH / 2, z);
    // Iconic red Voron Z-drive corner accents at bottom and top
    addBox(frameGroup, pillarSize + 4, 14, pillarSize + 4, accentMaterial, x, 9, z);
    addBox(frameGroup, pillarSize + 3, 8, pillarSize + 3, accentMaterial, x, frameH - 6, z);
  });

  // Top, bottom, and electronics-skirt horizontal extrusions
  [4.5, 16, frameH - 4.5].forEach((y, idx) => {
    const thick = idx === 1 ? 4 : pillarSize;
    [-halfW, halfW].forEach(pos => {
      addBox(frameGroup, frameW + pillarSize, thick, thick, chassisMaterial, 0, y, pos);
      addBox(frameGroup, thick, thick, frameW + pillarSize, chassisMaterial, pos, y, 0);
    });
  });

  // Front electronics skirt vents
  for (let i = -3; i <= 3; i++) {
    addBox(frameGroup, 14, 7, 2, darkDetailMaterial, i * 24, 10, halfW + 1);
  }

  // 4 vertical Z linear rails
  [
    [-halfW + 12, -halfW + 12],
    [halfW - 12, -halfW + 12],
    [-halfW + 12, halfW - 12],
    [halfW - 12, halfW - 12]
  ].forEach(([x, z]) => {
    addCyl(frameGroup, 2.2, 2.2, frameH - 18, 10, railMaterial, x, frameH / 2, z);
  });

  // Flying Gantry Side Y-rails (FIXED: properly positioned at ±sideX!)
  const sideX = BED_SIZE / 2 + 15;
  [-sideX, sideX].forEach(x => {
    addCyl(sideRailsGroup, 2.4, 2.4, BED_SIZE + 34, 10, railMaterial, x, 2, 0, Math.PI / 2, 0, 0);
    addBox(sideRailsGroup, 6, 6, BED_SIZE + 36, chassisMaterial, x, 7, 0);
  });

  // Gantry X-bridge + red Voron XY joints
  addBox(bridgeRailsGroup, BED_SIZE + 34, 6, 6, chassisMaterial, 0, 7, 0);
  addCyl(bridgeRailsGroup, 2.4, 2.4, BED_SIZE + 30, 10, railMaterial, 0, 2, 0, 0, 0, Math.PI / 2);
  [-sideX, sideX].forEach(x => {
    addBox(bridgeRailsGroup, 12, 12, 14, accentMaterial, x, 5, 0);
  });

  // StealthBurner Toolhead (nozzle tip at y = -20)
  // Rear carriage + Clockwork 2 extruder block
  addBox(toolheadGroup, 22, 22, 14, darkDetailMaterial, 0, 7, -3);
  addBox(toolheadGroup, 18, 12, 14, accentMaterial, 0, 16, 0);

  // Iconic StealthBurner front cowl (red upper face + angled dark cheeks)
  addBox(toolheadGroup, 22, 16, 12, accentMaterial, 0, 3, 6);
  addCyl(toolheadGroup, 7.5, 7.5, 4, 16, darkDetailMaterial, 0, 4, 11.5, Math.PI / 2, 0, 0);
  addCyl(toolheadGroup, 3.2, 3.2, 4.4, 12, accentMaterial, 0, 4, 11.7, Math.PI / 2, 0, 0);

  // Twin angled part-cooling ducts flanking nozzle
  addBox(toolheadGroup, 6.5, 16, 12, darkDetailMaterial, -9.5, -5, 4, 0, 0, 0.28);
  addBox(toolheadGroup, 6.5, 16, 12, darkDetailMaterial, 9.5, -5, 4, 0, 0, -0.28);

  // StealthBurner glowing status LED bar
  addBox(toolheadGroup, 10, 2.2, 1.5, ledMaterial, 0, -4.5, 11.8);

  // Hotend heatsink inside
  addCyl(toolheadGroup, 5.2, 5.2, 11, 14, heatsinkMaterial, 0, -7.5, 0);
}

// ============================================================
// 2. BAMBU LAB X1C (Sleek Enclosed CoreXY)
// ============================================================
function buildBambuX1C(frameW, frameH, BED_SIZE, frameGroup, sideRailsGroup, bridgeRailsGroup, toolheadGroup, mat) {
  const { chassisMaterial, railMaterial, accentMaterial, darkDetailMaterial, ledMaterial, heatsinkMaterial } = mat;
  const halfW = frameW / 2;

  // Sleek metallic silver-gray pillars (signature X1C brushed aluminum look)
  const corners = [
    [-halfW, -halfW],
    [halfW, -halfW],
    [-halfW, halfW],
    [halfW, halfW]
  ];
  corners.forEach(([x, z]) => {
    addBox(frameGroup, 10, frameH, 10, accentMaterial, x, frameH / 2, z);
  });

  // Top & bottom enclosure bezels
  [5, frameH - 6].forEach(y => {
    [-halfW, halfW].forEach(pos => {
      addBox(frameGroup, frameW + 10, 10, 10, chassisMaterial, 0, y, pos);
      addBox(frameGroup, 10, 10, frameW + 10, chassisMaterial, pos, y, 0);
    });
  });

  // Front top X1C display screen bar + LED light strip
  addBox(frameGroup, 58, 12, 5, darkDetailMaterial, -halfW + 44, frameH - 6, halfW + 5, -0.25, 0, 0);
  addBox(frameGroup, 50, 7, 1.2, ledMaterial, -halfW + 44, frameH - 6, halfW + 7.5, -0.25, 0, 0);

  // Side Auxiliary Part-Cooling Fan on left inner wall (iconic Bambu detail)
  addBox(frameGroup, 12, 16, 86, darkDetailMaterial, -halfW + 14, 34, 0);
  addBox(frameGroup, 4, 5, 76, accentMaterial, -halfW + 20, 36, 0);

  // 3 Z-axis leadscrews (2 front-sides, 1 rear-center like Bambu!)
  [
    [-halfW + 12, halfW - 35],
    [halfW - 12, halfW - 35],
    [0, -halfW + 12]
  ].forEach(([x, z]) => {
    addCyl(frameGroup, 2.4, 2.4, frameH - 18, 10, railMaterial, x, frameH / 2, z);
  });

  // Side Y linear rods
  const sideX = BED_SIZE / 2 + 15;
  [-sideX, sideX].forEach(x => {
    addCyl(sideRailsGroup, 2.6, 2.6, BED_SIZE + 32, 12, railMaterial, x, 3, 0, Math.PI / 2, 0, 0);
  });

  // Iconic dual Carbon-Fiber X-Rods (matte black)
  addCyl(bridgeRailsGroup, 2.6, 2.6, BED_SIZE + 30, 12, darkDetailMaterial, 0, 9, -2, 0, 0, Math.PI / 2);
  addCyl(bridgeRailsGroup, 2.6, 2.6, BED_SIZE + 30, 12, darkDetailMaterial, 0, -2, -2, 0, 0, Math.PI / 2);
  [-sideX, sideX].forEach(x => {
    addBox(bridgeRailsGroup, 10, 16, 12, darkDetailMaterial, x, 3.5, -1);
  });

  // Bambu Lab X1C Toolhead (compact futuristic magnetic cover)
  addBox(toolheadGroup, 24, 28, 22, darkDetailMaterial, 0, 3, 1);
  // Iconic metallic silver magnetic faceplate
  addBox(toolheadGroup, 22, 24, 4, accentMaterial, 0, 4, 11.5);
  // Glowing Bambu logo/status bar on front
  addBox(toolheadGroup, 11, 2.2, 1.5, ledMaterial, 0, 9, 13.8);
  // Lower LiDAR / cooling duct pod on side
  addBox(toolheadGroup, 7, 10, 10, darkDetailMaterial, -13, -7, 4);
  // Top PTFE tube stub
  addCyl(toolheadGroup, 1.8, 1.8, 12, 8, accentMaterial, 0, 22, 0);
  // Compact hotend heatsink
  addCyl(toolheadGroup, 4.8, 4.8, 10, 12, heatsinkMaterial, 0, -8, 0);
}

// ============================================================
// 3. PRUSA MK4 (Open-Frame Bedslinger + Nextruder)
// ============================================================
function buildPrusaMK4(frameW, frameH, BED_SIZE, frameGroup, sideRailsGroup, bridgeRailsGroup, toolheadGroup, mat) {
  const { chassisMaterial, railMaterial, accentMaterial, darkDetailMaterial, ledMaterial, heatsinkMaterial } = mat;
  const halfW = frameW / 2;
  const baseDepth = BED_SIZE + 84;

  // Lower Y-axis rectangular frame + dual smooth Y-rods underneath the moving bed
  [-halfW + 10, halfW - 10].forEach(x => {
    addBox(frameGroup, 8, 10, baseDepth, chassisMaterial, x, 5, 0);
  });
  [-baseDepth / 2 + 4, baseDepth / 2 - 4].forEach(z => {
    addBox(frameGroup, frameW - 12, 10, 8, chassisMaterial, 0, 5, z);
  });
  // Dual Y-axis smooth steel rods
  [-42, 42].forEach(x => {
    addCyl(frameGroup, 2.4, 2.4, baseDepth - 12, 10, railMaterial, x, 11, 0, Math.PI / 2, 0, 0);
  });

  // Iconic Prusa i3 vertical aluminum gantry arch (centered at z = 0)
  addBox(frameGroup, 14, frameH - 12, 7, chassisMaterial, -halfW + 7, frameH / 2, 0);
  addBox(frameGroup, 14, frameH - 12, 7, chassisMaterial, halfW - 7, frameH / 2, 0);
  addBox(frameGroup, frameW, 14, 7, chassisMaterial, 0, frameH - 7, 0);

  // Prusa Orange Z-top brackets & Z-bottom motor mounts
  [-halfW + 17, halfW - 17].forEach(x => {
    addBox(frameGroup, 16, 10, 14, accentMaterial, x, frameH - 12, 0);
    addBox(frameGroup, 18, 18, 18, darkDetailMaterial, x, 12, 0);
    // Z smooth rod + Z leadscrew
    addCyl(frameGroup, 2.2, 2.2, frameH - 28, 10, railMaterial, x - 3, frameH / 2, 4);
    addCyl(frameGroup, 2.0, 2.0, frameH - 28, 10, railMaterial, x + 3, frameH / 2, -3);
  });

  // Iconic Front xLCD screen angled at 45° with orange rotary knob
  addBox(frameGroup, 58, 22, 6, darkDetailMaterial, 0, 10, baseDepth / 2 + 6, -0.7, 0, 0);
  addBox(frameGroup, 36, 12, 1.5, ledMaterial, -6, 11, baseDepth / 2 + 8.5, -0.7, 0, 0);
  addCyl(frameGroup, 3.8, 3.8, 5, 12, accentMaterial, 20, 10, baseDepth / 2 + 9, Math.PI / 2 - 0.7, 0, 0);

  // Bedslinger X-Gantry (moves in Y/vertical only; z = 0)
  // Twin horizontal X smooth rods + iconic Prusa Orange X-ends
  addCyl(bridgeRailsGroup, 2.4, 2.4, frameW - 34, 10, railMaterial, 0, 10, 0, 0, 0, Math.PI / 2);
  addCyl(bridgeRailsGroup, 2.4, 2.4, frameW - 34, 10, railMaterial, 0, -4, 0, 0, 0, Math.PI / 2);
  [-halfW + 17, halfW - 17].forEach(x => {
    addBox(bridgeRailsGroup, 14, 22, 16, accentMaterial, x, 3, 0);
  });

  // Nextruder Toolhead (compact planetary gearbox + Prusa Orange accents + 45° fan)
  addBox(toolheadGroup, 22, 24, 18, darkDetailMaterial, 0, 4, 2);
  // Planetary gearbox circular face
  addCyl(toolheadGroup, 8, 8, 6, 16, accentMaterial, 0, 8, 10, Math.PI / 2, 0, 0);
  addCyl(toolheadGroup, 4, 4, 6.6, 12, darkDetailMaterial, 0, 8, 10.2, Math.PI / 2, 0, 0);
  // Signature angled front-left part-cooling blower fan
  addBox(toolheadGroup, 12, 14, 10, darkDetailMaterial, -10, -4, 7, 0, 0.45, 0.2);
  addBox(toolheadGroup, 10, 6, 8, accentMaterial, -4, -10, 6);
  // Heatsink
  addCyl(toolheadGroup, 5, 5, 11, 14, heatsinkMaterial, 0, -8, 0);
}

// ============================================================
// 4. CREALITY ENDER 3 (Classic V-Slot Bedslinger)
// ============================================================
function buildEnder3(frameW, frameH, BED_SIZE, frameGroup, sideRailsGroup, bridgeRailsGroup, toolheadGroup, mat) {
  const { chassisMaterial, railMaterial, accentMaterial, darkDetailMaterial, ledMaterial, heatsinkMaterial } = mat;
  const halfW = frameW / 2;
  const baseDepth = BED_SIZE + 80;

  // Classic Ender 3 H-base: side 4040 rails + central Y-axis 4040 beam
  [-halfW + 12, halfW - 12].forEach(x => {
    addBox(frameGroup, 12, 12, baseDepth, chassisMaterial, x, 6, 0);
  });
  addBox(frameGroup, frameW - 12, 12, 12, chassisMaterial, 0, 6, 0);
  // Central Y-axis extrusion + iconic Creality Blue Y-belt tensioner knob at front!
  addBox(frameGroup, 14, 12, baseDepth + 8, chassisMaterial, 0, 6, 0);
  addCyl(frameGroup, 5, 5, 6, 14, accentMaterial, 0, 6, baseDepth / 2 + 7, Math.PI / 2, 0, 0);

  // Vertical 2040 uprights + top 2020 crossbar
  [-halfW + 12, halfW - 12].forEach(x => {
    addBox(frameGroup, 10, frameH - 8, 16, chassisMaterial, x, frameH / 2, 0);
  });
  addBox(frameGroup, frameW - 10, 10, 10, chassisMaterial, 0, frameH - 5, 0);

  // Top-mounted Filament Spool Holder + Spool silhouette (classic Ender 3!)
  addBox(frameGroup, 8, 32, 8, darkDetailMaterial, -halfW + 46, frameH + 14, 0);
  addCyl(frameGroup, 4, 4, 24, 10, darkDetailMaterial, -halfW + 46, frameH + 26, -12, Math.PI / 2, 0, 0);
  // Filament spool flanges & core
  addCyl(frameGroup, 26, 26, 2.5, 20, darkDetailMaterial, -halfW + 46, frameH + 26, -6, Math.PI / 2, 0, 0);
  addCyl(frameGroup, 26, 26, 2.5, 20, darkDetailMaterial, -halfW + 46, frameH + 26, -20, Math.PI / 2, 0, 0);
  addCyl(frameGroup, 19, 19, 12, 18, accentMaterial, -halfW + 46, frameH + 26, -13, Math.PI / 2, 0, 0);

  // Single left-side Z-leadscrew (classic Ender 3)
  addCyl(frameGroup, 2.2, 2.2, frameH - 24, 10, railMaterial, -halfW + 24, frameH / 2, -6);

  // Front-right LCD screen box with blue knob
  addBox(frameGroup, 42, 24, 8, darkDetailMaterial, halfW - 22, 12, baseDepth / 2 + 4, -0.65, 0, 0);
  addBox(frameGroup, 24, 13, 1.5, ledMaterial, halfW - 28, 13, baseDepth / 2 + 7, -0.65, 0, 0);
  addCyl(frameGroup, 3.6, 3.6, 5, 12, accentMaterial, halfW - 8, 12, baseDepth / 2 + 8, Math.PI / 2 - 0.65, 0, 0);

  // X-Gantry 2020 extrusion + right-side blue X-belt tensioner knob
  addBox(bridgeRailsGroup, frameW - 20, 9, 9, chassisMaterial, 0, 4, 0);
  addCyl(bridgeRailsGroup, 4.5, 4.5, 6, 14, accentMaterial, halfW - 4, 4, 0, 0, 0, Math.PI / 2);

  // Sprite / Ender Direct-Drive Toolhead
  addBox(toolheadGroup, 24, 24, 20, darkDetailMaterial, 0, 3, 4);
  // Creality blue accent stripe across front
  addBox(toolheadGroup, 24.4, 3.5, 20.4, accentMaterial, 0, 9, 4);
  // Front fan circular cutout + side part-cooling duct
  addCyl(toolheadGroup, 7.5, 7.5, 2.5, 16, chassisMaterial, 0, 0, 13.5, Math.PI / 2, 0, 0);
  addBox(toolheadGroup, 7, 15, 12, darkDetailMaterial, 14, -4, 4);
  // Heatsink
  addCyl(toolheadGroup, 5, 5, 10, 14, heatsinkMaterial, 0, -8, 0);
}
