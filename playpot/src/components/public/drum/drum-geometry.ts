import * as THREE from 'three';

export type Profile = readonly (readonly [radius: number, height: number])[];

const FILLET_STEPS = 5;

/** A quarter circle of points from `from` to `to` degrees around a corner centre, for rounded profiles. */
function corner(centerR: number, centerY: number, radius: number, from: number, to: number): Profile {
  return Array.from({ length: FILLET_STEPS + 1 }, (_, step) => {
    const angle = THREE.MathUtils.degToRad(from + ((to - from) * step) / FILLET_STEPS);
    return [centerR + radius * Math.cos(angle), centerY + radius * Math.sin(angle)] as const;
  });
}

/**
 * A flat block with broadly rounded corners seen from above and softly bevelled top and bottom edges,
 * standing on y = 0. (A rounded box would round every edge alike and read as a pill.)
 */
export function slab(width: number, depth: number, height: number, cornerRadius: number, bevel: number) {
  const w = width / 2 - bevel, d = depth / 2 - bevel, r = Math.min(cornerRadius - bevel, w, d);
  const shape = new THREE.Shape();
  shape.moveTo(-w + r, -d);
  shape.lineTo(w - r, -d);
  shape.quadraticCurveTo(w, -d, w, -d + r);
  shape.lineTo(w, d - r);
  shape.quadraticCurveTo(w, d, w - r, d);
  shape.lineTo(-w + r, d);
  shape.quadraticCurveTo(-w, d, -w, d - r);
  shape.lineTo(-w, -d + r);
  shape.quadraticCurveTo(-w, -d, -w + r, -d);
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: height - bevel * 2, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 6, curveSegments: 32 });
  // Extrusion runs along z; turn it upright and lift the bottom bevel onto the floor.
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, bevel, 0);
  return geometry;
}

/** The Rollpot ticket outline, centred on the origin: rounded corners and a round notch in each short side. */
export function ticketShape(width: number, height: number) {
  const w = width / 2, h = height / 2, r = height * 0.14, notch = height * 0.15;
  const shape = new THREE.Shape();
  shape.moveTo(-w + r, -h);
  shape.lineTo(w - r, -h);
  shape.quadraticCurveTo(w, -h, w, -h + r);
  shape.lineTo(w, -notch);
  shape.absarc(w, 0, notch, -Math.PI / 2, Math.PI / 2, true);
  shape.lineTo(w, h - r);
  shape.quadraticCurveTo(w, h, w - r, h);
  shape.lineTo(-w + r, h);
  shape.quadraticCurveTo(-w, h, -w, h - r);
  shape.lineTo(-w, notch);
  shape.absarc(-w, 0, notch, Math.PI / 2, -Math.PI / 2, true);
  shape.lineTo(-w, -h + r);
  shape.quadraticCurveTo(-w, -h, -w + r, -h);
  return shape;
}

/** The cross-section of a ring from `inner` to `outer` radius and `thickness` long, with rounded edges. */
export function ringProfile(inner: number, outer: number, thickness: number, fillet: number): Profile {
  const f = Math.min(fillet, (outer - inner) / 2, thickness / 2);
  return [
    ...corner(outer - f, f, f, -90, 0),
    ...corner(outer - f, thickness - f, f, 0, 90),
    ...corner(inner + f, thickness - f, f, 90, 180),
    ...corner(inner + f, f, f, 180, 270),
    [outer - f, 0],
  ];
}

/** A solid knob `length` long with rounded outer edges and a round recess of `hole` radius in its face. */
export function knobProfile(radius: number, length: number, hole: number, fillet: number, recess: number): Profile {
  return [
    [0, 0],
    ...corner(radius - fillet, fillet, fillet, -90, 0),
    ...corner(radius - fillet, length - fillet, fillet, 0, 90),
    ...corner(hole + fillet / 2, length - fillet / 2, fillet / 2, 90, 180),
    [hole, length - recess],
    [0, length - recess],
  ];
}

/** Turns a profile around the axle (x axis), starting at `x`. */
export function turned(profile: Profile, x: number, segments = 72) {
  const geometry = new THREE.LatheGeometry(profile.map(([radius, height]) => new THREE.Vector2(radius, height)), segments);
  // Lathe turns around y; rotating by -90° about z sends y to +x, along the axle.
  geometry.rotateZ(-Math.PI / 2);
  geometry.translate(x, 0, 0);
  return geometry;
}
