import { clamp } from './motion';

export { approach } from './motion';

export type LightKind = 'moon' | 'window' | 'lantern' | 'reflection';
export type HeroLight = { readonly kind: LightKind; readonly x: number; readonly y: number; readonly size: number; readonly duration: number; readonly delay: number };
export type Firefly = { readonly x: number; readonly y: number; readonly dx: number; readonly dy: number; readonly duration: number; readonly delay: number };

const light = (kind: LightKind, x: number, y: number, size: number, duration: number, delay: number): HeroLight => ({ kind, x, y, size, duration, delay });

/**
 * Light sources measured on kingdom-journey.webp (1024×1536), as percentages of the painting.
 * x and y are the centre, size is the glow diameter as a share of the painting's width.
 */
export const HERO_LIGHTS: readonly HeroLight[] = [
  light('moon', 63.2, 6.8, 12, 9, 0),
  light('window', 68.5, 12.1, 1, 4.2, 0.4),
  light('window', 72.5, 14.3, 1.1, 5.1, 1.3),
  light('window', 69.4, 14.6, 1, 3.6, 2.2),
  light('window', 79.5, 15.7, 1.2, 6.3, 0.9),
  light('window', 61.7, 15.7, 1.1, 4.8, 3.1),
  light('window', 65.1, 16.2, 1.3, 5.6, 1.7),
  light('window', 81.6, 17, 1.2, 3.9, 2.6),
  light('window', 75.1, 17.3, 1.4, 4.4, 0.2),
  light('window', 85, 19.1, 1.1, 6.8, 4.1),
  light('window', 65.7, 22.2, 0.9, 3.3, 1.1),
  light('window', 71.3, 25.7, 1.2, 4.6, 2.9),
  light('window', 74.8, 27.2, 1.2, 5.4, 0.6),
  light('window', 64.3, 27.8, 1.1, 3.8, 3.4),
  light('window', 79.9, 28.4, 1.1, 6.1, 1.9),
  light('window', 71.3, 28.4, 1.8, 3.2, 0.3),
  light('window', 86.6, 29.6, 1.3, 5.2, 2.4),
  light('window', 66.9, 30.5, 2, 4.9, 1.5),
  light('window', 69, 31.8, 0.9, 3.5, 2.8),
  light('window', 69.5, 39.4, 1, 4.1, 0.8),
  light('lantern', 68.8, 60.1, 4.5, 2.4, 0),
  light('lantern', 85.4, 60.8, 5, 2.8, 1.1),
  light('reflection', 68.7, 72, 2.6, 3.4, 0.5),
];

/** Fireflies drift in the forest, placed as percentages of the visible hero art. dx and dy are pixels. */
export const FIREFLIES: readonly Firefly[] = [
  { x: 52, y: 62, dx: 24, dy: -18, duration: 11, delay: 0 },
  { x: 61, y: 74, dx: -20, dy: -26, duration: 13, delay: 2.5 },
  { x: 70, y: 52, dx: 18, dy: 14, duration: 9, delay: 1.2 },
  { x: 78, y: 81, dx: -26, dy: -12, duration: 14, delay: 4 },
  { x: 88, y: 58, dx: -14, dy: 22, duration: 10, delay: 3.1 },
  { x: 57, y: 88, dx: 30, dy: -20, duration: 12, delay: 6 },
  { x: 93, y: 76, dx: -22, dy: -24, duration: 15, delay: 1.8 },
  { x: 66, y: 44, dx: 16, dy: 20, duration: 12, delay: 5.2 },
  { x: 83, y: 47, dx: -18, dy: -16, duration: 11, delay: 7 },
  { x: 47, y: 79, dx: 22, dy: 12, duration: 13, delay: 3.6 },
  { x: 74, y: 67, dx: 12, dy: -28, duration: 10, delay: 8.4 },
  { x: 96, y: 88, dx: -30, dy: -8, duration: 16, delay: 2.2 },
];

/** The pointer as an offset from the viewport centre, from -1 to 1 on each axis. */
export function pointerTarget(clientX: number, clientY: number, width: number, height: number) {
  if (width <= 0 || height <= 0) return { x: 0, y: 0 };
  return { x: clamp((clientX / width) * 2 - 1, -1, 1), y: clamp((clientY / height) * 2 - 1, -1, 1) };
}
