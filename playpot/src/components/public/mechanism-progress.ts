/** Share of each stage in which the coin rests inside its node before travelling on. */
export const HOLD = 0.4;

export type RouteState = {
  readonly stage: number;
  readonly segment: number;
  readonly travel: number;
  readonly fills: readonly number[];
  readonly complete: boolean;
};

type Box = { readonly left: number; readonly right: number; readonly bottom?: number };
export type StepBox = { readonly top: number; readonly bottom: number };

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const easeInOut = (t: number) => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;

/**
 * How far the reading line has moved through the steps, from 0 (top of the first) to 1 (end of the last).
 * Each step spans one stage whatever its height, so longer copy on narrow screens stays in step.
 */
export function storyProgress(line: number, steps: readonly StepBox[]) {
  if (steps.length === 0 || line < steps[0].top) return 0;
  const index = steps.findIndex(step => line < step.bottom);
  if (index < 0) return 1;
  const { top, bottom } = steps[index];
  const local = bottom > top ? clamp01((line - top) / (bottom - top)) : 0;
  return (index + local) / steps.length;
}

/**
 * Beside the map, the reader looks at the viewport centre. When the map is stacked above the steps,
 * the reader looks at the middle of the open area below it.
 */
export function readingLine(viewportHeight: number, map: Box, steps: Box) {
  const stacked = map.left < steps.right && steps.left < map.right;
  const top = stacked ? Math.min(viewportHeight, Math.max(0, map.bottom ?? 0)) : 0;
  return (top + viewportHeight) / 2;
}

export function routeState(progress: number, count: number, reducedMotion = false): RouteState {
  const scaled = clamp01(progress) * count;
  const stage = Math.min(count - 1, Math.floor(scaled));
  const local = scaled - stage;
  const moving = easeInOut(clamp01((local - HOLD) / (1 - HOLD)));
  const travel = reducedMotion ? (local >= 1 ? 1 : 0) : moving;
  const fills = Array.from({ length: count }, (_, index) => index < stage ? 1 : index === stage ? travel : 0);
  return { stage, segment: stage, travel, fills, complete: fills[count - 1] >= 1 };
}

/** Scroll distance that brings a stage to the reading line with its coin at rest. */
export function scrollDeltaForStage(stage: number, line: number, steps: readonly StepBox[]) {
  const { top, bottom } = steps[stage];
  return top + (HOLD / 2) * (bottom - top) - line;
}
