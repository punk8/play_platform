import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL(`../src/components/public/${file}`, import.meta.url), 'utf8');
const STYLESHEETS = ['public-site.css', 'hero.css', 'mechanism.css'];
/** Decorative glyphs (✦ ✧) are drawn with text but are ornaments, not type. */
const ORNAMENTS = new Set(['.public-principles i', '.app-art-star', '.star-two', '.paper-corner:after', '.future-mark', '.document-end>span']);

/** Every declaration of a property, with the selector it belongs to. Handles @media nesting. */
function declarations(css, property) {
  const found = [];
  const walk = source => {
    let index = 0;
    while (index < source.length) {
      const open = source.indexOf('{', index);
      if (open < 0) return;
      let depth = 0, close = open;
      for (; close < source.length; close++) {
        if (source[close] === '{') depth++;
        if (source[close] === '}' && --depth === 0) break;
      }
      const prelude = source.slice(index, open).replace(/\/\*[\s\S]*?\*\//g, '').trim();
      const body = source.slice(open + 1, close);
      if (prelude.startsWith('@media')) walk(body);
      else if (!prelude.startsWith('@')) {
        for (const match of body.matchAll(new RegExp(`(?:^|;)\\s*${property}:([^;}]+)`, 'g'))) found.push({ selector: prelude, value: match[1].trim() });
      }
      index = close + 1;
    }
  };
  walk(css);
  return found;
}

test('TYPE01 the public site has one scale of seven sizes, none smaller than 12px', () => {
  const tokens = [...read('type.css').matchAll(/--type-([a-z]+):([^;}]+)/g)].map(([, name, value]) => ({ name, value }));
  assert.deepEqual(tokens.map(token => token.name), ['label', 'small', 'body', 'lead', 'title', 'heading', 'display']);
  for (const { name, value } of tokens) {
    const smallest = Number(value.match(/(\d+(?:\.\d+)?)px/)[1]);
    assert.ok(smallest >= 12, `--type-${name} can shrink to ${smallest}px`);
  }
});

test('TYPE02 every text size comes from the scale; only ornament glyphs size themselves', () => {
  for (const file of STYLESHEETS) {
    const stray = declarations(read(file), 'font-size').filter(({ selector }) => !ORNAMENTS.has(selector));
    assert.deepEqual(stray, [], `${file} sets its own text sizes`);
  }
  for (const { selector, value } of declarations(read('type.css'), 'font-size')) {
    assert.match(value, /^var\(--type-[a-z]+\)$/, `${selector} bypasses the scale`);
  }
});

test('TYPE03 the type roles load with the public shell and the map labels are real text', () => {
  assert.match(read('site-shell.tsx'), /import '\.\/type\.css';/);
  assert.doesNotMatch(read('mechanism-map.tsx'), /<text\b/, 'SVG text shrinks with the map instead of following the scale');
});
