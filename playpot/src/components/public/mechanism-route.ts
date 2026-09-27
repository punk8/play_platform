import { stages } from './mechanism-stages';

export type Point = { readonly x: number; readonly y: number };
export type Segment = { readonly from: Point; readonly control: Point; readonly to: Point };

/** Curve controls for each leg of the loop, from stage n to stage n + 1 (the last leg returns to the first). */
const CONTROLS: readonly Point[] = [{ x: 178, y: 112 }, { x: 448, y: 104 }, { x: 719, y: 112 }, { x: 700, y: 400 }, { x: 197, y: 400 }];
const SAMPLES = 64;

export const routeSegments: readonly Segment[] = stages.map((stage, index) => {
  const next = stages[(index + 1) % stages.length];
  return { from: { x: stage.x, y: stage.y }, control: CONTROLS[index], to: { x: next.x, y: next.y } };
});

export const segmentPath = ({ from, control, to }: Segment) => `M${from.x} ${from.y}Q${control.x} ${control.y} ${to.x} ${to.y}`;

function bezier({ from, control, to }: Segment, t: number): Point {
  const a = (1 - t) * (1 - t), b = 2 * t * (1 - t), c = t * t;
  return { x: a * from.x + b * control.x + c * to.x, y: a * from.y + b * control.y + c * to.y };
}

/** Cumulative arc length at evenly spaced curve parameters, so the coin can move at an even pace. */
function arcTable(segment: Segment): readonly number[] {
  const points = Array.from({ length: SAMPLES + 1 }, (_, index) => bezier(segment, index / SAMPLES));
  return points.reduce<number[]>((lengths, point, index) => index === 0 ? [0] : [...lengths, lengths[index - 1] + Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y)], []);
}

const tables = new Map(routeSegments.map(segment => [segment, arcTable(segment)]));

/** The point at a fraction (0–1) of the segment's length. */
export function pointOnSegment(segment: Segment, fraction: number): Point {
  const lengths = tables.get(segment) ?? arcTable(segment);
  const target = Math.min(1, Math.max(0, fraction)) * lengths[SAMPLES];
  const upper = Math.max(1, lengths.findIndex(length => length >= target));
  const span = lengths[upper] - lengths[upper - 1];
  const t = (upper - 1 + (span > 0 ? (target - lengths[upper - 1]) / span : 0)) / SAMPLES;
  return bezier(segment, t);
}
