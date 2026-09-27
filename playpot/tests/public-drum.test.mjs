import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DRUM_CENTER_Y, DRUM_SPEC, modelBounds, supportLegs } from '../src/components/public/drum/drum-spec.ts';
import { RANGE, REST, frameDistance, pointerOffset, tiltFor } from '../src/components/public/drum/drum-tilt.ts';

const close = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} is not ${expected}`);
const { base, drum, rim, axle, support, cap, badge } = DRUM_SPEC;

test('DRUM01 the barrel floats above the base and the supports carry the axle', () => {
  assert.ok(DRUM_CENTER_Y - drum.radius - rim.tube > base.height, 'the barrel clears the base');
  for (const leg of supportLegs()) {
    close(leg.bottom.y, base.height, 'legs stand on the base');
    close(leg.top.y, DRUM_CENTER_Y, 'legs meet the axle');
    assert.ok(Math.abs(leg.bottom.z) + support.leg / 2 <= base.depth / 2, 'feet stay on the base');
    assert.ok(Math.abs(leg.x) < base.width / 2 - base.radius, 'legs stand inside the rounded corners');
  }
  assert.ok(axle.from < -support.x && axle.to > support.x, 'the axle passes through both supports');
});

test('DRUM02 the lime cap sits outside the right rim and the badge fits the base front', () => {
  assert.ok(cap.from > drum.halfLength + rim.tube, 'cap clears the rim');
  assert.ok(Math.abs(badge.x) + badge.width / 2 < base.width / 2 - base.radius, 'badge stays on the flat of the front face');
  assert.ok(badge.y - badge.height / 2 > 0 && badge.y + badge.height / 2 < base.height, 'badge fits the base height');
});

test('DRUM03 the framing bounds contain every part of the model', () => {
  const bounds = modelBounds();
  assert.ok(bounds.min.x <= -base.width / 2 && bounds.max.x >= Math.max(base.width / 2, cap.to));
  assert.equal(bounds.min.y, 0);
  assert.ok(bounds.max.y >= DRUM_CENTER_Y + drum.radius + rim.tube);
  assert.ok(bounds.max.z >= Math.max(base.depth / 2, drum.radius + rim.tube));
});

test('DRUM04 at rest the drum holds its three-quarter pose; the pointer tilts it within bounds', () => {
  assert.deepEqual(tiltFor(null), REST);
  const right = tiltFor({ x: 1, y: 0 });
  close(right.yaw, REST.yaw + RANGE.yaw, 'turns towards a pointer on the right');
  close(right.elevation, REST.elevation, 'no vertical change');
  const above = tiltFor({ x: 0, y: -1 });
  close(above.elevation, REST.elevation - RANGE.elevation, 'a pointer above looks up at the drum');
  for (const offset of [{ x: 9, y: -9 }, { x: -9, y: 9 }]) {
    const pose = tiltFor(offset);
    assert.ok(Math.abs(pose.yaw - REST.yaw) <= RANGE.yaw + 1e-9 && Math.abs(pose.elevation - REST.elevation) <= RANGE.elevation + 1e-9);
  }
});

test('DRUM05 the pointer is measured from the drum, relative to the viewport', () => {
  const viewport = { width: 1000, height: 800 };
  assert.deepEqual(pointerOffset({ x: 300, y: 500 }, { x: 300, y: 500 }, viewport), { x: 0, y: 0 });
  assert.deepEqual(pointerOffset({ x: 800, y: 100 }, { x: 300, y: 500 }, viewport), { x: 1, y: -1 });
  assert.deepEqual(pointerOffset({ x: 5000, y: 5000 }, { x: 300, y: 500 }, viewport), { x: 1, y: 1 }, 'clamped');
  assert.deepEqual(pointerOffset({ x: 10, y: 10 }, { x: 0, y: 0 }, { width: 0, height: 0 }), { x: 0, y: 0 });
});

test('DRUM06 the camera backs away far enough to fit the model at any aspect', () => {
  const wide = frameDistance(2.4, 28, 1.6);
  const square = frameDistance(2.4, 28, 1);
  const tall = frameDistance(2.4, 28, 0.6);
  assert.ok(wide > 0 && square >= wide && tall > square, 'narrower views need more distance');
  assert.ok(Math.abs(square * Math.sin((14 * Math.PI) / 180) - 2.4 * 1.08) < 1e-9, 'the bounding sphere plus margin fills the frame');
});

test('DRUM07 three.js loads only with the drum and the picture stays as the fallback', () => {
  const canvas = readFileSync(new URL('../src/components/public/drum/drum-canvas.tsx', import.meta.url), 'utf8');
  assert.match(canvas, /import\('\.\/drum-stage'\)/, 'the 3D stage is a separate chunk');
  assert.doesNotMatch(canvas, /from 'three'/);
  assert.match(canvas, /step-drum\.png/, 'the rendered picture remains until the model is ready');
  for (const file of ['../src/components/public/app-feature.tsx', '../src/app/rollpot/page.tsx']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /<DrumCanvas\b/);
  }
});

test('DRUM08 the assembled model fills exactly the measured bounds, so every part sits where the spec puts it', async () => {
  const THREE = await import('three');
  const { createDrumModel } = await import('../src/components/public/drum/drum-model.ts');
  const model = createDrumModel({ glyph: new THREE.Texture(), grain: new THREE.Texture(), brushed: new THREE.Texture() });
  const box = new THREE.Box3().setFromObject(model.group);
  const bounds = modelBounds();
  for (const axis of ['x', 'y', 'z']) {
    assert.ok(Math.abs(box.min[axis] - bounds.min[axis]) < 0.02, `min ${axis}: ${box.min[axis]} vs ${bounds.min[axis]}`);
    assert.ok(Math.abs(box.max[axis] - bounds.max[axis]) < 0.02, `max ${axis}: ${box.max[axis]} vs ${bounds.max[axis]}`);
  }
  model.dispose();
});

test('DRUM09 solid parts cast full shadows, clear acrylic only a light one, and reflections none', async () => {
  const THREE = await import('three');
  const { createDrumModel } = await import('../src/components/public/drum/drum-model.ts');
  const model = createDrumModel({ glyph: new THREE.Texture(), grain: new THREE.Texture(), brushed: new THREE.Texture() });
  let clear = 0, solid = 0, reflections = 0;
  model.group.traverse(object => {
    if (!object.isMesh) return;
    const { material } = object;
    if (material.name === 'reflection') {
      reflections++;
      assert.equal(object.castShadow, false, 'a reflection layer casts no shadow');
      assert.equal(material.blendDstAlpha, THREE.OneFactor, 'reflections add light without adding opacity');
      return;
    }
    if (material.transparent && material.opacity < 0.5) {
      clear++;
      assert.ok(object.castShadow && object.customDepthMaterial?.alphaHash, 'clear acrylic casts a partial shadow');
      assert.ok(object.customDepthMaterial.opacity > 0 && object.customDepthMaterial.opacity < 0.5);
      return;
    }
    if (material.transparent) return;
    solid++;
    assert.ok(object.castShadow || object.receiveShadow, 'a solid part takes part in shadowing');
  });
  assert.ok(clear > 0 && solid > 0 && reflections > 0);
  model.dispose();
});

test('DRUM10 corners and edges are rounded, and the badge is a raised tile on the flat of the base', () => {
  assert.ok(base.radius >= 0.3, 'broad corners seen from above');
  assert.ok(base.bevel >= 0.05 && base.bevel <= 0.12, 'softened, not pillowed, top and bottom edges');
  assert.ok(badge.depth > 0, 'the badge stands proud of the base');
  assert.ok(badge.y - badge.height / 2 > base.bevel && badge.y + badge.height / 2 < base.height - base.bevel, 'the badge avoids the bevels');
});

test('DRUM11 the drum stands on a soft gradient, with no rings, line, stars or arch behind it', () => {
  const feature = readFileSync(new URL('../src/components/public/app-feature.tsx', import.meta.url), 'utf8');
  const rollpot = readFileSync(new URL('../src/app/rollpot/page.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/components/public/public-site.css', import.meta.url), 'utf8');
  assert.doesNotMatch(feature, /app-art-orbit|app-art-star/);
  assert.doesNotMatch(rollpot, /rollpot-arch/);
  assert.doesNotMatch(css, /app-art-orbit|\.app-art:after|app-art-star|\.star-(one|two)|rollpot-arch/);
  assert.match(css, /\.app-art,\.rollpot-art\{background:radial-gradient/);
});

test('DRUM12 nothing crops the shadow before the card edge: the canvas fills the art panel and the shadow fades first', async () => {
  const drumCss = readFileSync(new URL('../src/components/public/drum/drum.css', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/components/public/public-site.css', import.meta.url), 'utf8');
  assert.match(drumCss, /\.drum-canvas\{position:absolute;inset:0/, 'the canvas covers the whole panel');
  assert.doesNotMatch(css, /\.(app|rollpot)-drum\{/, 'no width limit narrows the canvas inside the panel');
  const { FADE, FLOOR } = await import('../src/components/public/drum/drum-ground.ts');
  const { SHADOW_EXTENT } = await import('../src/components/public/drum/drum-stage.ts');
  assert.ok(FLOOR.width / 2 > FADE.radiusX && FLOOR.depth / 2 > FADE.radiusZ, 'the floor ends beyond where its shadow has faded');
  assert.ok(SHADOW_EXTENT >= Math.max(FADE.radiusX, FADE.radiusZ) + 1, 'the light\'s shadow map reaches past the fade');
});
