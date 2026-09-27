import * as THREE from 'three';

export type DrumTextures = { readonly glyph: THREE.Texture; readonly grain: THREE.Texture; readonly brushed: THREE.Texture };

/** Clear acrylic casts a light, dithered shadow: this share of its fragments, blurred by the soft shadow map. */
const CLEAR_SHADOW = { scale: 2.2, min: 0.12, max: 0.34 } as const;

const clear = { transparent: true, depthWrite: false, side: THREE.DoubleSide } as const;
/** Names the reflection-only material, which casts no shadow. */
export const REFLECTION = 'reflection';

/**
 * Reflections only: a black surface whose Fresnel term brightens grazing angles, added onto whatever lies behind.
 * Colour is added but alpha left alone, so on the transparent canvas the highlights light up the page beneath
 * instead of turning the clear parts into an opaque grey.
 */
function createReflection() {
  // Front faces only and no clearcoat: stacked inner and outer surfaces would otherwise frost the barrel white.
  const material = new THREE.MeshPhysicalMaterial({ color: '#000000', roughness: 0.05, metalness: 0, ior: 1.5, envMapIntensity: 1.1, transparent: true, depthWrite: false, side: THREE.FrontSide });
  material.name = REFLECTION;
  material.blending = THREE.CustomBlending;
  material.blendEquation = THREE.AddEquation;
  material.blendSrc = THREE.OneFactor;
  material.blendDst = THREE.OneFactor;
  material.blendSrcAlpha = THREE.ZeroFactor;
  material.blendDstAlpha = THREE.OneFactor;
  return material;
}

export function createMaterials({ glyph, grain, brushed }: DrumTextures) {
  return {
    /** Soft-touch black: a fine grain varies the roughness and lifts a faint texture in the highlights. */
    ink: new THREE.MeshPhysicalMaterial({ color: '#121310', roughness: 0.6, roughnessMap: grain, bumpMap: grain, bumpScale: 0.35, metalness: 0.05, clearcoat: 0.3, clearcoatRoughness: 0.42 }),
    /** Brushed dark metal for the recessed top plate. */
    tray: new THREE.MeshStandardMaterial({ color: '#3b3d37', roughness: 0.5, roughnessMap: brushed, bumpMap: brushed, bumpScale: 0.12, metalness: 0.6 }),
    lime: new THREE.MeshPhysicalMaterial({ color: '#c9ed25', roughness: 0.4, roughnessMap: grain, clearcoat: 0.7, clearcoatRoughness: 0.14 }),
    glyph: new THREE.MeshStandardMaterial({ map: glyph, transparent: true, roughness: 0.55, polygonOffset: true, polygonOffsetFactor: -2 }),
    hole: new THREE.MeshStandardMaterial({ color: '#141809', roughness: 0.7 }),
    metal: new THREE.MeshStandardMaterial({ color: '#d2d3cc', roughness: 0.16, metalness: 1 }),
    darkMetal: new THREE.MeshStandardMaterial({ color: '#3f413b', roughness: 0.28, metalness: 0.9 }),
    /** The barrel's thin body: almost invisible face-on. */
    glass: new THREE.MeshPhysicalMaterial({ ...clear, color: '#f7f5ec', roughness: 0.08, opacity: 0.07 }),
    /** Thicker clear parts (rims, legs, axle) hold a little more body. */
    acrylic: new THREE.MeshPhysicalMaterial({ ...clear, color: '#e4e8dc', roughness: 0.06, opacity: 0.3 }),
    sheen: createReflection(),
    /** Dark lines where the acrylic's edges refract, as in the product render. */
    edge: new THREE.MeshStandardMaterial({ color: '#262a22', roughness: 0.2, metalness: 0.6, transparent: true, opacity: 0.85 }),
    /** Crisp outlines along the clear supports' edges, where thick acrylic refracts dark. */
    outline: new THREE.LineBasicMaterial({ color: '#262a22', transparent: true, opacity: 0.85 }),
    glint: new THREE.MeshPhysicalMaterial({ color: '#c6dc52', roughness: 0.2, metalness: 0.3, transparent: true, opacity: 0.45 }),
  };
}

export type DrumMaterials = ReturnType<typeof createMaterials>;

/** A depth material that lets a clear part cast a partial shadow in proportion to how much body it has. */
export function clearShadow(material: THREE.Material) {
  const opacity = THREE.MathUtils.clamp(material.opacity * CLEAR_SHADOW.scale, CLEAR_SHADOW.min, CLEAR_SHADOW.max);
  return new THREE.MeshDepthMaterial({ depthPacking: THREE.BasicDepthPacking, alphaHash: true, opacity });
}
