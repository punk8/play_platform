import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as model from '../src/lib/demo/model.ts';
import * as appearance from '../src/lib/demo/appearance.ts';

const require = createRequire(import.meta.url);
// Compile the actual view/store in memory. Tests never touch browser storage.
function loadSource(path, imports = {}, globals = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const compiledModule = { exports: {} };
  const run = runInNewContext(`(function(require, module, exports) { ${outputText}\n})`, globals);
  run((id) => Object.hasOwn(imports, id) ? imports[id] : require(id), compiledModule, compiledModule.exports);
  return compiledModule.exports;
}

const { HomeVariants } = loadSource('../src/components/demo/home-variants.tsx', { '@/lib/demo/model': model });
const { StyleSwitcher } = loadSource('../src/components/demo/style-switcher.tsx', { '@/lib/demo/appearance': appearance });
const now = Date.UTC(2026, 8, 6, 12);
const state = model.createDemo(now);
const format = (value) => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
const home = (style, period, demo = state, time = now) => renderToStaticMarkup(createElement(HomeVariants, {
  style, state: demo, period, now: time, onPeriodChange() {}, onRules() {},
}));

test('every new-style homepage renders the same period leaders, own rank and prize without mutating data', () => {
  const before = JSON.stringify(state);
  for (const { id } of appearance.SITE_STYLES.filter(({ id }) => id !== 'original')) {
    for (const period of ['daily', 'weekly', 'all-time']) {
      const html = home(id, period);
      const players = model.leaderboard(state, period, now);
      const you = players.find((player) => player.id === 'you');
      for (const player of players.slice(0, 3)) {
        assert.ok(html.includes(player.name), `${id}/${period}: ${player.name}`);
        assert.ok(html.includes(format(player.amount)), `${id}/${period}: amount`);
      }
      assert.ok(html.includes(`Your ${period} rank: ${you.rank}. ${you.name}, ${format(you.amount)} U participation.`));
      assert.ok(html.includes(format(model.roundStats(state).prize)));
      assert.match(html, /href="#play"/);
      assert.match(html, /href="#leaderboard"/);
      assert.match(html, /Ranked by participation, not winnings\. Demo data\./);
    }
  }
  assert.equal(JSON.stringify(state), before);
});

test('GitHub variant features exactly three leaders, keeping closed and completed draw states accurate', () => {
  const html = home('heritage', 'daily');
  assert.equal((html.match(/class="heritage-leader place-[123]"/g) || []).length, 3);
  assert.match(html, /<h1>PLAY<span>402<\/span><\/h1>/);
  assert.match(html, /aria-label="Leading players"/);
  assert.match(home('heritage', 'daily', state, state.closesAt), /Entries closed/);
  const settled = model.settleRound(state, 0, now);
  assert.match(home('heritage', 'daily', settled), /Round complete/);
  assert.doesNotMatch(html, /100 play402 tokens|10000x|Provably Fair|Connect Wallet|\/lucky-draw|\/api\//);
});

test('desktop buttons and mobile selector expose all six styles and the selected GitHub option', () => {
  const html = renderToStaticMarkup(createElement(StyleSwitcher, { value: 'heritage', onChange() {} }));
  assert.equal((html.match(/<button /g) || []).length, 6);
  assert.equal((html.match(/<option /g) || []).length, 6);
  assert.equal((html.match(/aria-pressed="true"/g) || []).length, 1);
  assert.match(html, /<option value="heritage" selected="">05 GitHub · Heritage<\/option>/);
});

test('switching all six styles writes only the preference key, preserving existing game records', () => {
  const savedGame = JSON.stringify(state);
  const storage = new Map([[model.DEMO_KEY, savedGame]]);
  const { selectStyle } = loadSource('../src/lib/demo/appearance-store.ts', { './appearance': appearance }, {
    localStorage: { setItem: (key, value) => storage.set(key, value) },
  });
  for (const { id } of appearance.SITE_STYLES) {
    selectStyle(id);
    assert.equal(storage.get(appearance.STYLE_KEY), id);
    assert.equal(storage.get(model.DEMO_KEY), savedGame);
  }
  assert.equal(storage.size, 2);
  const blocked = loadSource('../src/lib/demo/appearance-store.ts', { './appearance': appearance }, {
    localStorage: { setItem() { throw new Error('Storage blocked'); } },
  });
  assert.doesNotThrow(() => blocked.selectStyle('heritage'));
});

test('GitHub branding reuses the supplied local logo without importing the old wallet homepage', () => {
  const png = readFileSync(new URL('../public/Play402logo.png', import.meta.url));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const source = readFileSync(new URL('../src/components/demo/demo-site.tsx', import.meta.url), 'utf8');
  assert.match(source, /src="\/Play402logo\.png"/);
  assert.doesNotMatch(source, /legacy\/home-page|ConnectButton|JACKPOT_CONFIG/);
});
