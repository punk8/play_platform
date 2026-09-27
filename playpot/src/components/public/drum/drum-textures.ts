import * as THREE from 'three';
import { DRUM_SPEC } from './drum-spec';

const INK = '#10110d';

/** A small deterministic generator, so the surface texture is identical on every visit. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function canvasTexture(size: number, draw: (context: CanvasRenderingContext2D, size: number) => void, colorSpace: THREE.ColorSpace = THREE.NoColorSpace) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) draw(context, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = colorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 4;
  return texture;
}

/** Fine speckled grain around mid-grey: varies roughness and gives the satin black a soft-touch texture. */
export function createGrainTexture() {
  const next = random(7);
  const texture = canvasTexture(256, (context, size) => {
    const image = context.createImageData(size, size);
    for (let index = 0; index < image.data.length; index += 4) {
      const value = 118 + next() * 40;
      image.data.set([value, value, value, 255], index);
    }
    context.putImageData(image, 0, 0);
  });
  texture.repeat.set(3, 3);
  return texture;
}

/** Long horizontal streaks, as on brushed metal. */
export function createBrushedTexture() {
  const next = random(11);
  const texture = canvasTexture(256, (context, size) => {
    context.fillStyle = 'rgb(128,128,128)';
    context.fillRect(0, 0, size, size);
    for (let line = 0; line < 900; line++) {
      const shade = 90 + next() * 80;
      context.fillStyle = `rgba(${shade},${shade},${shade},0.35)`;
      context.fillRect(next() * size - size / 2, next() * size, size * (0.4 + next()), 1);
    }
  });
  texture.repeat.set(2, 2);
  return texture;
}

/** The brand's lower-case p, black on transparent: a slanted stem with a spur at its top-left and a round bowl. */
export function createGlyphTexture() {
  const texture = canvasTexture(256, (context, size) => {
    context.scale(size / 110, size / 110);
    context.transform(1, 0, -0.12, 1, 18, 4);
    context.fillStyle = INK;
    context.beginPath();
    context.roundRect(8, 2, 28, 98, 8);
    context.roundRect(-6, 2, 42, 20, 10);
    context.arc(60, 38, 36, 0, Math.PI * 2);
    context.fill();
    context.globalCompositeOperation = 'destination-out';
    context.beginPath();
    context.arc(62, 38, 15, 0, Math.PI * 2);
    context.fill();
  }, THREE.SRGBColorSpace);
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

/**
 * Contact shadow: the base's footprint, darkest right beneath it and feathered outwards by stacking ever larger,
 * fainter rounded rectangles (canvas blur filters are not available in every browser).
 */
export function createContactTexture() {
  const { base } = DRUM_SPEC;
  const texture = canvasTexture(256, (context, size) => {
    const scale = size / (base.width + 1.2);
    context.translate(size / 2, size / 2);
    for (let ring = 18; ring >= 0; ring--) {
      const spread = ring * 0.03;
      const width = (base.width + spread * 2) * scale, depth = (base.depth + spread * 2) * scale;
      context.fillStyle = `rgba(40,36,18,${0.045 * (1 - ring / 19)})`;
      context.beginPath();
      context.roundRect(-width / 2, -depth / 2, width, depth, (base.radius + spread) * scale);
      context.fill();
    }
  });
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

export const CONTACT_PLANE = { width: DRUM_SPEC.base.width + 1.2, depth: DRUM_SPEC.base.width + 1.2 } as const;
