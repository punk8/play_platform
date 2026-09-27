import { clamp } from '../motion';

export type Offset = { readonly x: number; readonly y: number };
export type Pose = { readonly yaw: number; readonly elevation: number };

/** The product render's view: nearly eye level, turned a little so the lime cap end faces the viewer. Radians. */
export const REST: Pose = { yaw: -0.5, elevation: 0.06 };
/** How far the pointer can turn the drum (yaw) and raise or lower the viewpoint (elevation) from rest. */
export const RANGE: Pose = { yaw: 0.34, elevation: 0.08 };
const FRAME_MARGIN = 1.08;

/** The pointer's offset from the drum, scaled so crossing half the viewport reaches the full tilt. */
export function pointerOffset(pointer: Offset, center: Offset, viewport: { width: number; height: number }): Offset {
  if (viewport.width <= 0 || viewport.height <= 0) return { x: 0, y: 0 };
  return {
    x: clamp((pointer.x - center.x) / (viewport.width / 2), -1, 1),
    y: clamp((pointer.y - center.y) / (viewport.height / 2), -1, 1),
  };
}

/**
 * The drum turns to face the pointer. A pointer above lowers the viewpoint, so the drum appears to look up at it;
 * moving the camera instead of pitching the model keeps the base planted on its shadow.
 */
export function tiltFor(offset: Offset | null): Pose {
  if (!offset) return REST;
  return {
    yaw: REST.yaw + clamp(offset.x, -1, 1) * RANGE.yaw,
    elevation: REST.elevation + clamp(offset.y, -1, 1) * RANGE.elevation,
  };
}

/** Camera distance at which a sphere of `radius` fits both the vertical and horizontal field of view. */
export function frameDistance(radius: number, fovDegrees: number, aspect: number, margin = FRAME_MARGIN) {
  const vertical = (fovDegrees * Math.PI) / 360;
  const horizontal = Math.atan(Math.tan(vertical) * aspect);
  return (radius * margin) / Math.sin(Math.min(vertical, horizontal));
}
