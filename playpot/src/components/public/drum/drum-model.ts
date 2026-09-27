import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { knobProfile, ringProfile, slab, ticketShape, turned } from './drum-geometry';
import { clearShadow, createMaterials, type DrumMaterials, type DrumTextures } from './drum-materials';
import { DRUM_CENTER_Y, DRUM_SPEC, supportLegs } from './drum-spec';

export type DrumModel = { readonly group: THREE.Group; dispose(): void };

/** Where the barrel's top and bottom silhouettes fall, seen from just above eye level. */
const EDGE_ANGLE = 0.1;
/** Edge rounding for the clear acrylic parts. */
const FILLET = 0.012;

type Vec3 = THREE.Vector3Tuple;
type Builder = ReturnType<typeof createBuilder>;

/** Lays a y-axis geometry (cylinder, capsule) along the axle. */
const axial = <T extends THREE.BufferGeometry>(geometry: T) => geometry.rotateZ(-Math.PI / 2);
/** Turns an xy-plane geometry (circle, torus) to face along the axle. */
const facing = <T extends THREE.BufferGeometry>(geometry: T) => geometry.rotateY(Math.PI / 2);
const onAxle = (x: number): Vec3 => [x, DRUM_CENTER_Y, 0];

/** Adds meshes to the drum, keeping everything that needs disposing and setting how each part takes shadows. */
function createBuilder(group: THREE.Group, materials: DrumMaterials) {
  const geometries: THREE.BufferGeometry[] = [];
  const depthMaterials: THREE.Material[] = [];
  const place = (geometry: THREE.BufferGeometry, material: THREE.Material, position: Vec3) => {
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...position);
    group.add(mesh);
    return mesh;
  };
  /** Clear or tinted parts cast a light shadow in proportion to their body. */
  const lightShadow = (mesh: THREE.Mesh, material: THREE.Material) => {
    mesh.castShadow = true;
    mesh.customDepthMaterial = clearShadow(material);
    depthMaterials.push(mesh.customDepthMaterial);
  };
  return {
    geometries,
    depthMaterials,
    /** An opaque part: casts a full shadow. */
    solid(geometry: THREE.BufferGeometry, material: THREE.Material, position: Vec3 = [0, 0, 0]) {
      const mesh = place(geometry, material, position);
      mesh.castShadow = true;
      return mesh;
    },
    /** A clear part: a faint body, plus a reflection-only twin sharing its geometry. */
    clear(geometry: THREE.BufferGeometry, material: THREE.Material, position: Vec3 = [0, 0, 0]) {
      const body = place(geometry, material, position);
      lightShadow(body, material);
      const reflection = new THREE.Mesh(geometry, materials.sheen);
      reflection.position.set(...position);
      group.add(reflection);
      return body;
    },
    /** Dark outlines along a clear part's hard edges; they follow the part's own position and rotation. */
    outline(part: THREE.Mesh) {
      const edges = new THREE.EdgesGeometry(part.geometry, 30);
      geometries.push(edges);
      part.add(new THREE.LineSegments(edges, materials.outline));
    },
    /** A thin tinted detail line. */
    line(geometry: THREE.BufferGeometry, material: THREE.Material, position: Vec3) {
      const mesh = place(geometry, material, position);
      if (material.opacity < 0.5) lightShadow(mesh, material);
      else mesh.castShadow = true;
      return mesh;
    },
  };
}

function buildBase(build: Builder, materials: DrumMaterials) {
  const { base, tray, badge } = DRUM_SPEC;
  build.solid(slab(base.width, base.depth, base.height, base.radius, base.bevel), materials.ink);
  const plate = build.solid(slab(base.width - tray.inset * 2, base.depth - tray.inset * 2, tray.height, base.radius - tray.inset, tray.bevel), materials.tray, [0, base.height - tray.height * 0.6, 0]);
  plate.castShadow = false;
  plate.receiveShadow = true;
  // The badge: a lime ticket tile set into the front face, with the brand p printed on it.
  const bevel = 0.006;
  const tile = new THREE.ExtrudeGeometry(ticketShape(badge.width - bevel * 2, badge.height - bevel * 2), { depth: badge.depth - bevel, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 3, curveSegments: 24 });
  const front = base.depth / 2 - 0.002;
  build.solid(tile, materials.lime, [badge.x, badge.y, front]);
  build.solid(new THREE.PlaneGeometry(badge.height * 0.8, badge.height * 0.8), materials.glyph, [badge.x, badge.y, front + badge.depth + 0.001]).castShadow = false;
}

function buildBarrel(build: Builder, materials: DrumMaterials) {
  const { drum, rim } = DRUM_SPEC;
  build.clear(axial(new THREE.CylinderGeometry(drum.radius * 0.995, drum.radius * 0.995, drum.halfLength * 2, 128, 1, true)), materials.glass, onAxle(0));
  for (const side of [1, -1]) {
    build.line(axial(new THREE.CylinderGeometry(rim.line * 0.7, rim.line * 0.7, drum.halfLength * 2, 8)), materials.edge, [0, DRUM_CENTER_Y + side * drum.radius * Math.cos(EDGE_ANGLE), -side * drum.radius * Math.sin(EDGE_ANGLE)]);
  }
  const outer = drum.radius + rim.tube;
  const thickness = 0.05;
  for (const x of [-drum.halfLength, drum.halfLength]) {
    build.clear(facing(new THREE.CircleGeometry(drum.radius - 0.01, 128)), materials.glass, onAxle(x));
    build.clear(turned(ringProfile(drum.radius * rim.inner, outer, thickness, FILLET), x - thickness / 2, 128), materials.acrylic, onAxle(0));
    build.line(facing(new THREE.TorusGeometry(outer - 0.006, rim.line * 0.9, 8, 128)), materials.edge, onAxle(x));
    build.line(facing(new THREE.TorusGeometry(drum.radius * rim.inner + 0.004, rim.line * 0.8, 8, 128)), materials.edge, onAxle(x));
    build.line(facing(new THREE.TorusGeometry(drum.radius, rim.line * 0.5, 8, 128)), materials.glint, onAxle(x));
  }
}

function buildAxle(build: Builder, materials: DrumMaterials) {
  const { drum, axle, hub, support, cap } = DRUM_SPEC;
  const length = axle.to - axle.from;
  build.clear(axial(new THREE.CapsuleGeometry(axle.radius, length - axle.radius * 2, 8, 24)), materials.acrylic, onAxle((axle.from + axle.to) / 2));
  // Left end: two stepped clear hubs.
  build.clear(turned(ringProfile(axle.radius, hub.radius, hub.thickness, FILLET), -drum.halfLength - 0.15), materials.acrylic, onAxle(0));
  build.clear(turned(ringProfile(axle.radius, hub.radius * 0.65, 0.08, FILLET), -support.x - 0.14), materials.acrylic, onAxle(0));
  // Right end: a dark bearing, a polished collar and the lime cap with its recessed centre.
  build.solid(turned(ringProfile(axle.radius, hub.radius * 0.95, 0.05, 0.01), drum.halfLength + 0.06), materials.darkMetal, onAxle(0));
  build.solid(turned(ringProfile(axle.radius, cap.radius * 0.95, cap.from - support.x - 0.03, 0.012), support.x + 0.03), materials.metal, onAxle(0));
  build.solid(turned(knobProfile(cap.radius, cap.to - cap.from, cap.hole, 0.035, 0.03), cap.from), materials.lime, onAxle(0));
  build.solid(facing(new THREE.CircleGeometry(cap.hole, 32)), materials.hole, onAxle(cap.to - 0.029));
}

function buildSupports(build: Builder, materials: DrumMaterials) {
  const { base, hub, support } = DRUM_SPEC;
  for (const leg of supportLegs()) {
    const top = new THREE.Vector3(leg.top.x, leg.top.y, leg.top.z);
    const bottom = new THREE.Vector3(leg.bottom.x, leg.bottom.y, leg.bottom.z);
    const mesh = build.clear(new RoundedBoxGeometry(support.thickness, top.distanceTo(bottom), support.leg, 3, 0.018), materials.acrylic, [leg.x, (top.y + bottom.y) / 2, (top.z + bottom.z) / 2]);
    // Rotating about x by a turns the box's long (y) axis to (0, cos a, sin a): from the foot up to the axle.
    mesh.rotation.x = Math.atan2(top.z - bottom.z, top.y - bottom.y);
    build.outline(mesh);
  }
  for (const x of [-support.x, support.x]) {
    build.clear(turned(ringProfile(0, hub.radius * 1.1, support.thickness, FILLET), x - support.thickness / 2), materials.acrylic, onAxle(0));
    build.outline(build.clear(new RoundedBoxGeometry(support.thickness * 2.4, 0.03, support.spread * 2 + support.leg * 1.6, 2, 0.012), materials.acrylic, [x, base.height + 0.015, 0]));
  }
}

/** Builds the drum as a group whose origin sits on the floor beneath the axle's midpoint. */
export function createDrumModel(textures: DrumTextures): DrumModel {
  const group = new THREE.Group();
  const materials = createMaterials(textures);
  const build = createBuilder(group, materials);
  buildBase(build, materials);
  buildBarrel(build, materials);
  buildAxle(build, materials);
  buildSupports(build, materials);
  return {
    group,
    dispose() {
      for (const geometry of build.geometries) geometry.dispose();
      for (const material of [...Object.values(materials), ...build.depthMaterials]) material.dispose();
    },
  };
}
