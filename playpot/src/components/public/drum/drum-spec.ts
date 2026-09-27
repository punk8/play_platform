/**
 * Proportions of the Rollpot drum, measured from the product render (step-drum.png) with the barrel radius as the unit.
 * The axle runs along x, the base's front face looks towards +z and the floor is y = 0.
 */
export const DRUM_SPEC = {
  /** `radius` rounds the corners seen from above; `bevel` softens the top and bottom edges. */
  base: { width: 3.2, depth: 1.8, height: 0.55, radius: 0.34, bevel: 0.07 },
  tray: { inset: 0.12, height: 0.03, bevel: 0.008 },
  drum: { radius: 1, halfLength: 1.05, clearance: 0.2 },
  /** Each rim is a clear acrylic band reaching `tube` past the barrel, edged by two thin dark lines. */
  rim: { tube: 0.036, inner: 0.965, line: 0.01 },
  axle: { radius: 0.05, from: -1.45, to: 1.34 },
  hub: { radius: 0.2, thickness: 0.06 },
  support: { x: 1.22, spread: 0.72, leg: 0.14, thickness: 0.05 },
  cap: { radius: 0.22, from: 1.32, to: 1.54, hole: 0.055 },
  /** A raised lime tile standing `depth` proud of the base's front face. */
  badge: { x: -0.5, y: 0.28, width: 0.5, height: 0.36, depth: 0.02 },
} as const;

export const DRUM_CENTER_Y = DRUM_SPEC.base.height + DRUM_SPEC.drum.clearance + DRUM_SPEC.drum.radius;

type Point = { readonly x: number; readonly y: number; readonly z: number };
export type SupportLeg = { readonly x: number; readonly top: Point; readonly bottom: Point };

/** The four A-frame legs: a pair at each end of the axle, splayed towards the front and back of the base. */
export function supportLegs(): readonly SupportLeg[] {
  const { base, support } = DRUM_SPEC;
  return [-support.x, support.x].flatMap(x => [-support.spread, support.spread].map(z => ({
    x,
    top: { x, y: DRUM_CENTER_Y, z: 0 },
    bottom: { x, y: base.height, z },
  })));
}

/** An axis-aligned box around every part, used to frame the camera. */
export function modelBounds() {
  const { base, drum, rim, cap } = DRUM_SPEC;
  const reach = drum.radius + rim.tube;
  const depth = Math.max(base.depth / 2, reach);
  return {
    min: { x: -base.width / 2, y: 0, z: -depth },
    max: { x: Math.max(base.width / 2, cap.to), y: DRUM_CENTER_Y + reach, z: depth },
  };
}
