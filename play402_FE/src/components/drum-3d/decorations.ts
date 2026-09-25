import * as THREE from 'three';
import { DRUM_PALETTE } from './palette';

export const DIE_SIZE = 0.69;
const DIE_RADIUS = 0.075;
export const DIE_DURATION = 1.32;
const smooth = (v: number) => { const t = THREE.MathUtils.clamp(v, 0, 1); return t * t * (3 - 2 * t); };

/** Choreographed prop motion only. It has no draw, quantity or random-result state. */
export class DieMotion {
  readonly position = new THREE.Vector3(2.5, 0.035 + DIE_SIZE / 2, 0.10);
  readonly rotation = new THREE.Quaternion();
  elapsed = 0;
  active = false;
  rolls = 0;
  lift = 0;
  private restingAtFront = false;
  private lean = 0;
  private euler = new THREE.Euler();

  constructor() { this.pose(0); }
  start() {
    if (this.active) return false;
    this.elapsed = 0; this.active = true; this.rolls++;
    return true;
  }
  reset() {
    this.active = false; this.elapsed = 0; this.rolls = 0;
    this.restingAtFront = false; this.lean = 0; this.pose(0);
  }
  finish() {
    if (this.active) this.restingAtFront = !this.restingAtFront;
    this.active = false; this.elapsed = 0; this.lean = 0; this.pose(0);
  }
  update(dt: number, hovering: boolean, paused: boolean, reduced: boolean) {
    if (paused || reduced) return false;
    this.lean = THREE.MathUtils.damp(this.lean, hovering && !this.active ? 1 : 0, 9, dt);
    if (this.active) {
      this.elapsed = Math.min(DIE_DURATION, this.elapsed + dt);
      if (this.elapsed >= DIE_DURATION) { this.finish(); return true; }
    }
    this.pose(this.elapsed);
    return false;
  }
  private pose(t: number) {
    const from = this.restingAtFront ? 0.60 : 0.10;
    const to = this.restingAtFront ? 0.10 : 0.60;
    const direction = this.restingAtFront ? -1 : 1;
    let turn = 0, sway = this.lean * 0.065, travel = 0;
    this.lift = 0;
    if (this.active && t < 0.12) {
      turn = -direction * 0.12 * smooth(t / 0.12);
    } else if (this.active && t < 0.74) {
      const u = (t - 0.12) / 0.62;
      travel = smooth(u);
      turn = -direction * (Math.PI * 2 * travel + 0.12 * (1 - u) ** 2);
      sway = Math.sin(Math.PI * u) * 0.16;
      this.lift = Math.sin(Math.PI * u) * 0.55;
    } else if (this.active) {
      const u = (t - 0.74) / (DIE_DURATION - 0.74);
      travel = 1;
      turn = -direction * Math.PI * 2 + Math.sin(u * Math.PI * 4) * 0.085 * (1 - u) ** 2;
      this.lift = Math.abs(Math.sin(u * Math.PI * 2)) * 0.12 * (1 - u) ** 2;
      sway = Math.sin(u * Math.PI * 3) * 0.045 * (1 - u);
    }
    this.euler.set(turn, -0.24, sway);
    this.rotation.setFromEuler(this.euler);
    this.position.set(2.5, 0, THREE.MathUtils.lerp(from, to, travel));
    // Exact vertical support of a rounded box: a smaller box plus a sphere.
    const q = this.rotation;
    const support = (DIE_SIZE / 2 - DIE_RADIUS) * (
      Math.abs(2 * (q.x * q.y + q.z * q.w)) +
      Math.abs(1 - 2 * (q.x * q.x + q.z * q.z)) +
      Math.abs(2 * (q.y * q.z - q.x * q.w))
    ) + DIE_RADIUS;
    this.position.y = 0.035 + support + this.lift;
  }
}

const PIPS: [number, number][][] = [
  [], [[0, 0]], [[-0.16, 0.16], [0.16, -0.16]],
  [[-0.16, 0.16], [0, 0], [0.16, -0.16]],
  [[-0.16, -0.16], [-0.16, 0.16], [0.16, -0.16], [0.16, 0.16]],
  [[-0.16, -0.16], [-0.16, 0.16], [0, 0], [0.16, -0.16], [0.16, 0.16]],
  [[-0.16, -0.16], [-0.16, 0], [-0.16, 0.16], [0.16, -0.16], [0.16, 0], [0.16, 0.16]],
];

export function createDieGeometry() {
  // Keep a regular face grid: RoundedBoxGeometry concentrates its subdivisions
  // on corners and leaves the face centers as large, uncarvable triangles.
  const geometry = new THREE.BoxGeometry(DIE_SIZE, DIE_SIZE, DIE_SIZE, 48, 48, 48);
  const positions = geometry.getAttribute('position');
  const colors = new Float32Array(positions.count * 3);
  const shell = new THREE.Color(DRUM_PALETTE.dieLime), dark = new THREE.Color('#142206'), color = new THREE.Color();
  for (let i = 0; i < positions.count; i++) {
    const p = [positions.getX(i), positions.getY(i), positions.getZ(i)];
    const core = p.map(v => THREE.MathUtils.clamp(v, -DIE_SIZE / 2 + DIE_RADIUS, DIE_SIZE / 2 - DIE_RADIUS));
    const delta = p.map((v, j) => v - core[j]);
    const length = Math.hypot(...delta);
    for (let j = 0; j < 3; j++) p[j] = core[j] + delta[j] / length * DIE_RADIUS;
    const abs = p.map(Math.abs);
    const axis = abs[0] > abs[1] && abs[0] > abs[2] ? 0 : abs[1] > abs[2] ? 1 : 2;
    const sign = Math.sign(p[axis]);
    const face = axis === 0 ? (sign > 0 ? 3 : 4) : axis === 1 ? (sign > 0 ? 1 : 6) : (sign > 0 ? 5 : 2);
    const u = p[(axis + 1) % 3], v = p[(axis + 2) % 3];
    let radius = Infinity;
    for (const pip of PIPS[face]) radius = Math.min(radius, Math.hypot(u - pip[0] * DIE_SIZE / 0.76, v - pip[1] * DIE_SIZE / 0.76));
    // Carve the face itself, so dots remain recessed when viewed during a tumble.
    const bowl = 1 - smooth(radius / 0.054);
    p[axis] -= sign * bowl * 0.032;
    positions.setXYZ(i, p[0], p[1], p[2]);
    color.copy(shell).lerp(dark, 1 - smooth((radius - 0.031) / 0.015));
    color.toArray(colors, i * 3);
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function paperCurve(x: number, y: number, extra: number) {
  const u = x / 0.36, v = y / 0.24;
  return (0.046 + extra * 0.025) * u * u + 0.027 * u * v + 0.012 * v * v * u;
}

export function createCurvedPaperGeometry({ w = 0.36, h = 0.24, halfThickness = 0.0025, strength = 1, cols = 36, rows = 20, morph = true } = {}) {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  const colors: number[] = [];
  const curve = (x: number, y: number, extra: number) => paperCurve(x / w * 0.36, y / h * 0.24, extra) * strength;
  const edgeAt = (y: number) => {
    const ay = Math.abs(y);
    if (ay < 0.052) return w - Math.sqrt(0.052 ** 2 - ay ** 2) * 0.84;
    if (ay > h - 0.018) return w - 0.018 + Math.sqrt(Math.max(0, 0.018 ** 2 - (ay - h + 0.018) ** 2));
    return w;
  };
  for (const side of [1, -1]) {
    const offset = positions.length / 3;
    for (let j = 0; j <= rows; j++) {
      const y = -h + j / rows * h * 2, edge = edgeAt(y);
      for (let i = 0; i <= cols; i++) {
        const x = -edge + i / cols * edge * 2;
        positions.push(x, y, side * halfThickness + curve(x, y, 0));
        uvs.push(side > 0 ? (x / w + 1) / 2 : (1 - x / w) / 2, (y / h + 1) / 2);
        colors.push(1, 1, 1);
        if (i < cols && j < rows) {
          const a = offset + j * (cols + 1) + i, b = a + 1, c = a + cols + 1, d = c + 1;
          indices.push(...(side > 0 ? [a, b, c, b, d, c] : [a, c, b, b, c, d]));
        }
      }
    }
  }
  const stride = (cols + 1) * (rows + 1);
  const rim = (a: number, b: number) => {
    const first = positions.length / 3;
    for (const index of [a, a + stride, b, b + stride]) {
      positions.push(positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2]);
      uvs.push(-2, -2); colors.push(0.83, 0.79, 0.68);
    }
    indices.push(first, first + 1, first + 2, first + 2, first + 1, first + 3);
  };
  for (let i = 0; i < cols; i++) { rim(i + 1, i); rim(rows * (cols + 1) + i, rows * (cols + 1) + i + 1); }
  for (let j = 0; j < rows; j++) { rim(j * (cols + 1), (j + 1) * (cols + 1)); rim((j + 1) * (cols + 1) + cols, j * (cols + 1) + cols); }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices); geometry.computeVertexNormals();
  if (!morph) { geometry.computeBoundingSphere(); return geometry; }
  const target = geometry.clone(), targetPositions = target.getAttribute('position');
  for (let i = 0; i < targetPositions.count; i++) {
    const x = targetPositions.getX(i), y = targetPositions.getY(i);
    targetPositions.setZ(i, targetPositions.getZ(i) + curve(x, y, 1) - curve(x, y, 0));
  }
  target.computeVertexNormals();
  geometry.morphAttributes.position = [targetPositions.clone()];
  geometry.morphAttributes.normal = [target.getAttribute('normal').clone()];
  target.dispose();
  geometry.computeBoundingSphere();
  return geometry;
}

export function createPaperMaterial(color: string, artwork: THREE.Texture, vertexColors = false) {
  const material = new THREE.MeshStandardMaterial({ color, vertexColors, roughness: 0.88, metalness: 0, envMapIntensity: 0.32 });
  // Print into the lit paper material itself. Both the ink and silhouette follow
  // the same geometry/morph; there is no floating, unlit logo plane.
  material.onBeforeCompile = shader => {
    shader.uniforms.ticketArtwork = { value: artwork };
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vPaperUv;');
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvPaperUv = uv;');
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nuniform sampler2D ticketArtwork; varying vec2 vPaperUv;');
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      vec2 paperP=(vPaperUv-vec2(.5))/vec2(.57,.90)+.5;
      float inside=step(0.,paperP.x)*step(paperP.x,1.)*step(0.,paperP.y)*step(paperP.y,1.);
      vec3 sourceInk=texture2D(ticketArtwork,vec2(310./1448.,1.-610./1086.)+paperP*vec2(400./1448.,380./1086.)).rgb;
      float mark=(1.-smoothstep(.10,.34,max(sourceInk.r,max(sourceInk.g,sourceInk.b))))*inside;
      float dots=0.;
      if(vPaperUv.y>.13 && vPaperUv.y<.87){float y=fract(vPaperUv.y*9.)-.5; dots=max(1.-step(.010,length(vec2(vPaperUv.x-.11,y/9.))),1.-step(.010,length(vec2(vPaperUv.x-.89,y/9.))));}
      diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.004,.006,.002),max(mark,dots*.7));
      float grain=sin(vPaperUv.x*173.+sin(vPaperUv.y*91.))*sin(vPaperUv.y*157.);
      diffuseColor.rgb*=1.+grain*.012;
    `);
  };
  material.customProgramCacheKey = () => 'playpot-curved-paper-v2';
  return material;
}

/** Small paper scraps have a crease/curl and a fixed contact edge, even while flexing. */
export function createConfettiGeometry(length: number, width: number, folded: boolean) {
  const geometry = new THREE.PlaneGeometry(length, width, 18, 4);
  const positions = geometry.getAttribute('position');
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i), z = positions.getY(i), u = x / (length / 2);
    const y = folded ? Math.abs(x) * 0.48 : (u + 1) ** 2 * 0.022;
    positions.setXYZ(i, x, y, z + (folded ? 0 : Math.sin(u * Math.PI) * 0.012));
  }
  geometry.computeVertexNormals();
  const target = geometry.clone(), targetPositions = target.getAttribute('position');
  for (let i = 0; i < targetPositions.count; i++) {
    const x = targetPositions.getX(i), u = x / (length / 2);
    targetPositions.setY(i, targetPositions.getY(i) + (folded ? Math.abs(u) : (u + 1) ** 2) * 0.026);
  }
  target.computeVertexNormals();
  geometry.morphAttributes.position = [targetPositions.clone()];
  geometry.morphAttributes.normal = [target.getAttribute('normal').clone()];
  target.dispose(); geometry.computeBoundingSphere();
  return geometry;
}

export function createDecorations(artwork: THREE.Texture, contactTexture: THREE.Texture) {
  const group = new THREE.Group();
  const floating = new THREE.Mesh(createCurvedPaperGeometry(), createPaperMaterial(DRUM_PALETTE.paperLime, artwork, true));
  floating.name = 'floating-ticket'; floating.scale.setScalar(1.32);
  const floatHome = new THREE.Vector3(-1.91, 4.15, 0.45), floatPose = new THREE.Euler(0.22, 0.30, -0.31);
  floating.position.copy(floatHome); floating.rotation.copy(floatPose);

  const restingGeometry = createCurvedPaperGeometry({ h: 0.26, strength: 1.15 });
  const restPositions = restingGeometry.getAttribute('position');
  const restTarget = restingGeometry.morphAttributes.position![0];
  // Flex only the middle of the sheet: its floor/base contact edges stay fixed.
  for (let i = 0; i < restTarget.count; i++) {
    const along = THREE.MathUtils.clamp((restPositions.getY(i) / 0.26 + 1) / 2, 0, 1);
    restTarget.setZ(i, restPositions.getZ(i) + Math.sin(along * Math.PI) * 0.025);
  }
  const restNormalSource = restingGeometry.clone();
  restNormalSource.setAttribute('position', restTarget.clone()); restNormalSource.computeVertexNormals();
  restingGeometry.morphAttributes.normal = [restNormalSource.getAttribute('normal').clone()];
  restNormalSource.dispose(); restingGeometry.computeBoundingSphere();
  const resting = new THREE.Mesh(restingGeometry, createPaperMaterial(DRUM_PALETTE.paperCream, artwork, true));
  resting.name = 'resting-ticket'; resting.scale.setScalar(1.12); resting.rotation.set(-0.68, 0.12, -0.10);
  const vertex = new THREE.Vector3(); let minY = Infinity, minZ = Infinity;
  for (let i = 0; i < restPositions.count; i++) {
    vertex.fromBufferAttribute(restPositions, i).multiply(resting.scale).applyQuaternion(resting.quaternion);
    minY = Math.min(minY, vertex.y); minZ = Math.min(minZ, vertex.z);
  }
  resting.position.set(-1.25, 0.033 - minY, 1.159 - minZ);
  for (const paper of [floating, resting]) { paper.castShadow = true; paper.receiveShadow = true; group.add(paper); }

  const dieMaterial = new THREE.MeshPhysicalMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.48, clearcoat: 0.10, clearcoatRoughness: 0.42, envMapIntensity: 0.35 });
  const die = new THREE.Mesh(createDieGeometry(), dieMaterial); die.name = 'resin-die';
  die.castShadow = true; die.receiveShadow = true; group.add(die);
  const shadows: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>[] = [];
  function contactShadow(w: number, h: number, x: number, z: number, opacity: number) {
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: contactTexture, transparent: true, depthWrite: false, opacity }));
    shadow.rotation.x = -Math.PI / 2; shadow.position.set(x, 0.032, z); group.add(shadow); shadows.push(shadow);
    return shadow;
  }
  const dieShadow = contactShadow(1.06, 0.98, 2.5, 0.10, 1);
  contactShadow(0.96, 0.54, resting.position.x, resting.position.z + 0.12, 0.8);
  const confettiSpecs = [
    { color: DRUM_PALETTE.paperLime, length: 0.42, width: 0.105, folded: false, x: -2.16, z: 1.16, angle: -0.55 },
    { color: '#a086d0', length: 0.23, width: 0.17, folded: true, x: -0.38, z: 1.65, angle: 0.38 },
    { color: '#e57154', length: 0.32, width: 0.095, folded: false, x: 1.16, z: 1.54, angle: -0.75 },
    { color: '#b9ad75', length: 0.20, width: 0.14, folded: true, x: 2.32, z: -0.70, angle: 0.20 },
  ];
  const scraps = confettiSpecs.map((spec, i) => {
    const scrap = new THREE.Mesh(createConfettiGeometry(spec.length, spec.width, spec.folded), new THREE.MeshStandardMaterial({ color: spec.color, side: THREE.DoubleSide, roughness: 0.9, metalness: 0, envMapIntensity: 0.25 }));
    scrap.name = `ground-confetti-${i}`; scrap.position.set(spec.x, 0.033, spec.z); scrap.rotation.y = spec.angle;
    scrap.castShadow = true; scrap.receiveShadow = true; group.add(scrap);
    const shadow = contactShadow(spec.length * 1.28, spec.width * 1.8, spec.x, spec.z, 0.58);
    shadow.rotation.z = -spec.angle;
    return scrap;
  });
  const motion = new DieMotion();
  let hoverDie = false, gustAge = 10, gustStrength = 0;
  const hover = new THREE.Vector2(), pointer = new THREE.Vector2(10, 10), projected = new THREE.Vector3();
  const restorePapers = () => {
    floating.position.copy(floatHome); floating.rotation.copy(floatPose); floating.morphTargetInfluences![0] = 0.2;
    resting.morphTargetInfluences![0] = 0; scraps.forEach(scrap => { scrap.morphTargetInfluences![0] = 0; });
  };
  restorePapers();
  die.geometry.computeBoundingBox();
  const bounds = die.geometry.boundingBox!;
  const corner = new THREE.Vector3();
  return {
    group, motion,
    setDieHover(value: boolean) { hoverDie = value; },
    setPointer(x: number, y: number) { pointer.set(x, y); },
    gust(strength = 1) { gustAge = 0; gustStrength = THREE.MathUtils.clamp(strength, 0, 1); },
    reset() { motion.reset(); hoverDie = false; gustAge = 10; gustStrength = 0; hover.set(0, 0); pointer.set(10, 10); restorePapers(); },
    update(dt: number, elapsed: number, paused: boolean, reduced: boolean, camera: THREE.Camera) {
      const completed = motion.update(dt, hoverDie, paused, reduced);
      if (!paused && !reduced) gustAge += dt;
      // End at an exact rest instead of leaving perpetual microscopic motion.
      const gust = reduced || gustAge >= 2.4 ? 0 : Math.exp(-gustAge * 2.2) * Math.sin(gustAge * 9) * gustStrength;
      if (!paused || reduced) {
        projected.copy(floating.position).project(camera);
        const dx = pointer.x - projected.x, dy = pointer.y - projected.y, close = dx * dx + dy * dy < 0.14;
        hover.x = THREE.MathUtils.damp(hover.x, !reduced && close ? dx : 0, 5, dt);
        hover.y = THREE.MathUtils.damp(hover.y, !reduced && close ? dy : 0, 5, dt);
        const wave = reduced ? 0 : Math.sin(elapsed * 1.22) * 0.72 + Math.sin(elapsed * 0.53) * 0.28;
        const secondary = reduced ? 0 : Math.sin(elapsed * 0.81);
        const viewBias = THREE.MathUtils.clamp(Math.atan2(camera.position.x, camera.position.z) - 0.55, -0.9, 0.57) * 0.25;
        floating.position.copy(floatHome); floating.position.y += wave * 0.028 + gust * 0.028;
        floating.position.x += secondary * 0.012;
        floating.rotation.set(floatPose.x + secondary * 0.055 + hover.y * 0.35,
          floatPose.y + viewBias + wave * 0.075 + hover.x * 0.4 + gust * 0.09,
          floatPose.z + secondary * 0.035 + gust * 0.075);
        floating.morphTargetInfluences![0] = reduced ? 0.2 : 0.28 + wave * 0.14 + Math.abs(gust) * 0.22;
        resting.morphTargetInfluences![0] = Math.abs(gust) * 0.8;
        scraps.forEach((scrap, i) => { scrap.morphTargetInfluences![0] = Math.abs(gust) * (i % 2 ? 0.9 : 0.65); });
      }
      die.position.copy(motion.position); die.quaternion.copy(motion.rotation);
      dieShadow.position.x = die.position.x; dieShadow.position.z = die.position.z;
      dieShadow.scale.setScalar(1 + motion.lift * 0.95);
      dieShadow.material.opacity = 1 - motion.lift * 0.85;
      group.updateMatrixWorld(true);
      return completed;
    },
    screenBounds(camera: THREE.Camera, width: number, height: number) {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const x of [bounds.min.x, bounds.max.x]) for (const y of [bounds.min.y, bounds.max.y]) for (const z of [bounds.min.z, bounds.max.z]) {
        corner.set(x, y, z).applyMatrix4(die.matrixWorld).project(camera);
        const px = (corner.x + 1) * width / 2, py = (1 - corner.y) * height / 2;
        left = Math.min(left, px); right = Math.max(right, px); top = Math.min(top, py); bottom = Math.max(bottom, py);
      }
      return { x: (left + right) / 2, y: (top + bottom) / 2, width: Math.max(44, right - left + 4), height: Math.max(44, bottom - top + 4) };
    },
    dispose() {
      for (const object of [floating, resting, die, ...scraps, ...shadows]) { object.geometry.dispose(); object.material.dispose(); }
      // Artwork and contact texture are owned and disposed by the parent scene.
    },
  };
}
