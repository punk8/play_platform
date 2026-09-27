const SETTLED = 0.001;

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Moves part of the way towards the target each frame, snapping once the gap is imperceptible. */
export function approach(current: number, target: number, factor: number) {
  const next = current + (target - current) * clamp(factor, 0, 1);
  return Math.abs(target - next) < SETTLED ? target : next;
}
