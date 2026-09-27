import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FIREFLIES, HERO_LIGHTS, approach, pointerTarget } from '../src/components/public/hero-atmosphere.ts';

const inside = value => value >= 0 && value <= 100;

test('HERO01 every light sits on the painting and flickers at a calm pace', () => {
  assert.ok(HERO_LIGHTS.length >= 12 && HERO_LIGHTS.length <= 32, 'a bounded number of lights');
  for (const light of HERO_LIGHTS) {
    assert.ok(inside(light.x) && inside(light.y), `light outside the painting: ${light.x}, ${light.y}`);
    assert.ok(light.size > 0 && light.size <= 12);
    assert.ok(light.duration >= 1.5 && light.duration <= 12, 'no strobing and no frozen lights');
    assert.ok(light.delay >= 0 && light.delay < light.duration);
    assert.ok(['moon', 'window', 'lantern', 'reflection'].includes(light.kind));
  }
});

test('HERO02 the bridge lanterns stay aligned with the lamps in the painting', () => {
  const lanterns = HERO_LIGHTS.filter(light => light.kind === 'lantern');
  for (const [x, y] of [[68.8, 60.1], [85.4, 60.8]]) {
    assert.ok(lanterns.some(light => Math.abs(light.x - x) < 0.6 && Math.abs(light.y - y) < 0.6), `missing lantern at ${x}, ${y}`);
  }
});

test('HERO03 fireflies stay few, inside the scene and near their starting point', () => {
  assert.ok(FIREFLIES.length > 0 && FIREFLIES.length <= 16);
  for (const firefly of FIREFLIES) {
    assert.ok(inside(firefly.x) && inside(firefly.y));
    assert.ok(Math.hypot(firefly.dx, firefly.dy) <= 60, 'a short drift');
    assert.ok(firefly.duration >= 6 && firefly.delay >= 0);
  }
});

test('HERO04 pointer easing moves part of the way, never overshoots and settles exactly', () => {
  assert.equal(approach(0, 1, 0.1), 0.1);
  assert.equal(approach(1, -1, 0.25), 0.5);
  assert.equal(approach(0.9995, 1, 0.1), 1, 'snaps once close enough');
  assert.equal(approach(0, 1, 4), 1, 'an oversized factor cannot overshoot');
  assert.equal(approach(0.3, 0.3, 0.1), 0.3);
});

test('HERO05 the pointer maps to a bounded offset around the viewport centre', () => {
  assert.deepEqual(pointerTarget(500, 400, 1000, 800), { x: 0, y: 0 });
  assert.deepEqual(pointerTarget(0, 800, 1000, 800), { x: -1, y: 1 });
  assert.deepEqual(pointerTarget(-300, 2000, 1000, 800), { x: -1, y: 1 }, 'clamped outside the window');
  assert.deepEqual(pointerTarget(10, 10, 0, 0), { x: 0, y: 0 }, 'no size, no offset');
});

test('HERO06 the hero keeps its painting description and trades the edition mark for a scroll cue', () => {
  const page = readFileSync(new URL('../src/app/(platform)/page.tsx', import.meta.url), 'utf8');
  const scene = readFileSync(new URL('../src/components/public/hero-scene.tsx', import.meta.url), 'utf8');
  assert.match(page, /<HeroScene \/>/);
  assert.match(page, /hero-scroll-cue/);
  assert.doesNotMatch(page, /hero-edition/);
  assert.match(scene, /alt="An engraved mountain kingdom/);
});

test('HERO07 the brand line appears once, beside the wordmark, with the current logo', () => {
  const shell = readFileSync(new URL('../src/components/public/site-shell.tsx', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../src/app/(platform)/page.tsx', import.meta.url), 'utf8');
  assert.match(shell, /<BrandMark [^>]*\/><span>Playpot<\/span><small>THE KINGDOM OF PLAY<\/small>/, 'the tagline sits next to the wordmark, not under it');
  assert.doesNotMatch(shell, /Crest/, 'the old crest mark is retired');
  assert.doesNotMatch(page, /THE KINGDOM OF PLAY/, 'the hero does not repeat the tagline');
});
