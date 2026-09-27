import * as THREE from 'three';
import { CONTACT_PLANE } from './drum-textures';

/** The cast shadow fades out between these fractions of an ellipse around the drum, so the projection reads as a gradient. */
export const FADE = { radiusX: 4, radiusZ: 3.2, start: 0.35, end: 1 } as const;
/** The shadow-catching floor, larger than the fade so its edges never show. */
export const FLOOR = { width: FADE.radiusX * 2.6, depth: FADE.radiusZ * 2.6 } as const;
const SHADOW = { color: '#2b2716', opacity: 0.42 } as const;

/**
 * A shadow catcher: an invisible floor that shows only the soft shadow the key light projects, fading with distance.
 * Patching ShadowMaterial keeps three's shadow sampling and only scales its alpha.
 */
function createFloor() {
  const material = new THREE.ShadowMaterial({ color: SHADOW.color, opacity: SHADOW.opacity, depthWrite: false });
  material.onBeforeCompile = shader => {
    shader.uniforms.fade = { value: new THREE.Vector4(FADE.radiusX, FADE.radiusZ, FADE.start, FADE.end) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGround;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\n\tvGround = ( modelMatrix * vec4( transformed, 1.0 ) ).xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGround;\nuniform vec4 fade;')
      .replace(
        'gl_FragColor = vec4( color, opacity * ( 1.0 - getShadowMask() ) );',
        'float falloff = 1.0 - smoothstep( fade.z, fade.w, length( vGround / fade.xy ) );\n\tgl_FragColor = vec4( color, opacity * falloff * ( 1.0 - getShadowMask() ) );',
      );
  };
  const geometry = new THREE.PlaneGeometry(FLOOR.width, FLOOR.depth);
  geometry.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  mesh.renderOrder = -1;
  return { mesh, dispose() { geometry.dispose(); material.dispose(); } };
}

/** The dark footprint right under the base; it belongs to the drum and turns with it. */
function createContact(texture: THREE.Texture) {
  const geometry = new THREE.PlaneGeometry(CONTACT_PLANE.width, CONTACT_PLANE.depth);
  geometry.rotateX(-Math.PI / 2);
  const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.y = 0.002;
  mesh.renderOrder = -1;
  return { mesh, dispose() { geometry.dispose(); material.dispose(); } };
}

export function createGround(contactTexture: THREE.Texture) {
  const floor = createFloor();
  const contact = createContact(contactTexture);
  return { floor: floor.mesh, contact: contact.mesh, dispose() { floor.dispose(); contact.dispose(); } };
}
