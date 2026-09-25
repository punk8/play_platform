import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SITE_STYLES, STYLE_KEY, parseStyle } from '../src/lib/demo/appearance.ts';
import { DEMO_KEY } from '../src/lib/demo/model.ts';

test('all six approved designs are selectable and uniquely identified', () => {
  assert.deepEqual(SITE_STYLES.map((style) => style.id), ['original', 'arena', 'club', 'pulse', 'carnival', 'heritage']);
  for (const { id } of SITE_STYLES) assert.equal(parseStyle(id), id);
});

test('missing or invalid appearance preferences use the recommended arena design', () => {
  for (const value of [null, undefined, '', '{}', 'dark', '__proto__', 1, {}, ['club']]) {
    assert.equal(parseStyle(value), 'arena');
  }
});

test('appearance storage is isolated from the existing demo data', () => {
  assert.notEqual(STYLE_KEY, DEMO_KEY);
  const source = readFileSync(new URL('../src/lib/demo/appearance-store.ts', import.meta.url), 'utf8');
  assert.match(source, /localStorage\.setItem\(STYLE_KEY, appearance\)/);
  assert.doesNotMatch(source, /updateDemo|createDemo|DEMO_KEY|localStorage\.clear|removeItem/);
});

test('Carnival decoration is a project-local PNG with a real alpha channel', () => {
  const png = readFileSync(new URL('../public/demo/carnival-chips.png', import.meta.url));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png[25], 6, 'RGBA PNG preserves the transparent background');
  const source = readFileSync(new URL('../src/components/demo/home-variants.tsx', import.meta.url), 'utf8');
  assert.match(source, /carnival && <Image[^>]*src="\/demo\/carnival-chips\.png"[^>]*alt=""/);
  assert.doesNotMatch(source, /\.codex\/generated_images/);
});
