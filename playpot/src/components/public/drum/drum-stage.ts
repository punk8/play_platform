import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { approach } from '../motion';
import { createGround } from './drum-ground';
import { createDrumModel } from './drum-model';
import { modelBounds } from './drum-spec';
import { createBrushedTexture, createContactTexture, createGlyphTexture, createGrainTexture } from './drum-textures';
import { REST, frameDistance, pointerOffset, tiltFor, type Pose } from './drum-tilt';

export type DrumStage = { setReducedMotion(value: boolean): void; dispose(): void };
type Options = { reducedMotion: boolean; onReady(): void; onError(): void };

/** A fairly wide lens, like the product render's, so both rim faces read through the clear barrel. */
const FOV = 32;
const EASE = 0.07;
/** Target of the camera: below the model's middle, so the drum sits high and clears the card's caption. */
const LOOK_DROP = 0.3;
/** Half-size of the key light's shadow map; it must reach past the floor's fade so no shadow is cut off. */
export const SHADOW_EXTENT = 6;

/** Studio reflections for the glass and metal. Regenerated after a lost WebGL context, whose render targets are gone. */
function createEnvironment(renderer: THREE.WebGLRenderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const environment = pmrem.fromScene(room, 0.04);
  room.dispose();
  pmrem.dispose();
  return environment;
}

/**
 * Key light high on the left and a little in front: the whole wheel's soft shadow falls behind the drum and to the
 * right, staying inside the card instead of running off its edge.
 */
function addLights(scene: THREE.Scene) {
  const key = new THREE.DirectionalLight('#fffaf1', 2.6);
  key.position.set(-3.6, 6.4, 2.6);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -SHADOW_EXTENT, right: SHADOW_EXTENT, top: SHADOW_EXTENT, bottom: -SHADOW_EXTENT, near: 0.5, far: 20 });
  key.shadow.radius = 12;
  key.shadow.blurSamples = 16;
  key.shadow.bias = -0.0005;
  const fill = new THREE.DirectionalLight('#ffffff', 0.6);
  fill.position.set(4, 4, -4);
  scene.add(key, fill, new THREE.HemisphereLight('#f9fcff', '#7b7667', 0.7));
}

/**
 * Renders the drum into `host` on a transparent canvas. The drum turns towards the mouse and eases back to rest when
 * the pointer leaves the window. Frames are drawn only while the pose is moving and the drum is on screen.
 */
export function createDrumStage(host: HTMLElement, { reducedMotion, onReady, onError }: Options): DrumStage {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 0.92;
  // Variance shadow maps blur the shadow itself, giving the soft, graded projection a product shot has.
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  const canvas = renderer.domElement;
  canvas.className = 'drum-webgl';
  host.append(canvas);

  const scene = new THREE.Scene();
  let environment = createEnvironment(renderer);
  scene.environment = environment.texture;
  scene.environmentIntensity = 0.8;
  addLights(scene);

  const textures = { glyph: createGlyphTexture(), grain: createGrainTexture(), brushed: createBrushedTexture(), contact: createContactTexture() };
  const model = createDrumModel(textures);
  const ground = createGround(textures.contact);
  model.group.add(ground.contact);
  scene.add(ground.floor, model.group);

  const bounds = modelBounds();
  const sweep = Math.hypot(Math.max(-bounds.min.x, bounds.max.x), bounds.max.z);
  const radius = Math.max(sweep, (bounds.max.y - bounds.min.y) / 2);
  const target = new THREE.Vector3(0, (bounds.min.y + bounds.max.y) / 2 - LOOK_DROP, 0);
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 60);

  let pose: Pose = REST;
  let goal: Pose = REST;
  let distance = frameDistance(radius, FOV, 1);
  let tracking = !reducedMotion;
  let visible = true;
  let frame = 0;

  const render = () => {
    model.group.rotation.y = pose.yaw;
    camera.position.set(0, target.y + distance * Math.sin(pose.elevation), distance * Math.cos(pose.elevation));
    camera.lookAt(target);
    renderer.render(scene, camera);
  };
  const tick = () => {
    frame = 0;
    pose = { yaw: approach(pose.yaw, goal.yaw, EASE), elevation: approach(pose.elevation, goal.elevation, EASE) };
    render();
    if (pose.yaw !== goal.yaw || pose.elevation !== goal.elevation) schedule();
  };
  function schedule() {
    if (!frame && visible) frame = requestAnimationFrame(tick);
  }
  const resize = () => {
    const { width, height } = host.getBoundingClientRect();
    if (width < 2 || height < 2) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    distance = frameDistance(radius, FOV, camera.aspect);
    render();
  };
  const follow = (event: PointerEvent) => {
    if (!tracking || event.pointerType !== 'mouse') return;
    const box = host.getBoundingClientRect();
    goal = tiltFor(pointerOffset({ x: event.clientX, y: event.clientY }, { x: box.left + box.width / 2, y: box.top + box.height / 2 }, { width: window.innerWidth, height: window.innerHeight }));
    schedule();
  };
  const rest = () => { goal = REST; schedule(); };
  // Preventing the default lets the browser restore the context later (mobile Safari drops it for background tabs).
  const lost = (event: Event) => { event.preventDefault(); cancelAnimationFrame(frame); frame = 0; onError(); };
  const restored = () => {
    environment.dispose();
    environment = createEnvironment(renderer);
    scene.environment = environment.texture;
    resize();
    onReady();
  };

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(host);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? true;
    if (visible) schedule();
    else { cancelAnimationFrame(frame); frame = 0; }
  });
  visibility.observe(host);
  window.addEventListener('pointermove', follow, { passive: true });
  document.documentElement.addEventListener('mouseleave', rest);
  canvas.addEventListener('webglcontextlost', lost);
  canvas.addEventListener('webglcontextrestored', restored);

  resize();
  onReady();

  return {
    setReducedMotion(value) {
      tracking = !value;
      if (value) { goal = REST; pose = REST; render(); }
    },
    dispose() {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      visibility.disconnect();
      window.removeEventListener('pointermove', follow);
      document.documentElement.removeEventListener('mouseleave', rest);
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
      model.dispose();
      ground.dispose();
      for (const texture of Object.values(textures)) texture.dispose();
      environment.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
