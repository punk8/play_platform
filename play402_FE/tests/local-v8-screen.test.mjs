import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LocalViewController } from '../src/adapters/client/local-view-controller.ts';
import { viewHarness, testCode } from './local-view-fixtures.mjs';
import { sessionCookieName } from '../src/server/local-view/service.ts';

const { build } = createRequire(import.meta.resolve('tsx/package.json'))('esbuild');

const compiled = await build({ entryPoints: ['src/components/local-v8/view.tsx'], bundle: true, platform: 'node', format: 'cjs',
  write: false, metafile: true, jsx: 'automatic', loader: { '.css': 'empty' }, external: ['react', 'react-dom', 'next/image'], logLevel: 'silent' });
const exported = { exports: {} };
vm.runInThisContext('(function(require,module,exports){' + compiled.outputFiles[0].text + '\n})')(createRequire(import.meta.url), exported, exported.exports);
const { LocalV8Screen } = exported.exports;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function setup(t, populate = true) {
  const h = await viewHarness(populate); let cookie;
  const controller = new LocalViewController(async body => {
    const r = await h.service.handle(body, cookie);
    if (r.cookie !== undefined) cookie = sessionCookieName + '=' + r.cookie;
    return r.body;
  });
  t.after(() => { controller.stop(); h.service.close(); });
  controller.start(); await flush(); await controller.connect(testCode); await flush();
  return { ...h, controller, state: controller.snapshot() };
}
function render(state, controller) {
  const html = renderToStaticMarkup(createElement(LocalV8Screen, { state, controller, accessCode: '', setAccessCode() {}, connect() {}, lookup() {} }));
  assert.doesNotMatch(html, /\p{Script=Han}/u);
  assert.match(html, /class="local-v8" lang="en"/);
  return html;
}
function metric(html, id) { return html.match(new RegExp('data-testid="' + id + '"[^>]*>(.*?)<', 's'))?.[1]; }

test('V8 shell starts without fabricated balances, round results or wallet actions', () => {
  const controller = new LocalViewController(async () => { throw Error('No network'); });
  const html = render(controller.snapshot(), controller);
  assert.match(html, /Local simulation/); assert.match(html, /Local read-only access code/);
  assert.equal(metric(html, 'participation-amount'), '—'); assert.equal(metric(html, 'own-tickets'), '—');
  assert.doesNotMatch(html, /482\.10|ROUND #402|Connect Wallet|<button[^>]*>[^<]*(Draw now|Claim prize)/);
  assert.match(html, /href="\/local-buy"/); assert.match(html, /target="_blank"/);
  assert.match(html, /Purchases need separate authorization/); assert.match(html, /href="#v8-content"/);
});
test('V8 reads real round, total personal tickets and fixed pagination without adding page rows as totals', async t => {
  const h = await setup(t), html = render(h.state, h.controller);
  assert.equal(metric(html, 'participation-amount'), '6');
  assert.equal(metric(html, 'round-tickets'), '6'); assert.equal(metric(html, 'own-tickets'), '3');
  assert.match(html, /Round test leaderboard/); assert.match(html, /alice/); assert.match(html, /bob/);
  assert.match(html, /Fixed pagination snapshot/); assert.match(html, /View transaction/);
  assert.match(html, /for="v8-account"/); assert.match(html, /<select id="v8-account"/);
  assert.match(html, /aria-label="Connection and purchase access"/);
  assert.doesNotMatch(html, new RegExp(testCode));
});
test('valid zero-ticket data is explicitly empty, with no invented winner or rank', async t => {
  const h = await setup(t, false), html = render(h.state, h.controller);
  assert.equal(metric(html, 'participation-amount'), '0'); assert.equal(metric(html, 'own-tickets'), '0');
  assert.match(html, /No ranked accounts yet/); assert.match(html, /No valid tickets yet/); assert.match(html, /Not implemented/);
});
for (const phase of ['loading', 'error']) test(`V8 ${phase} clears displayed totals rather than substituting zero`, async t => {
  const h = await setup(t), result = { phase, value: null, message: phase === 'error' ? 'Data is not synced.' : null };
  const html = render({ ...h.state, round: result, leaderboard: result, entries: result }, h.controller);
  assert.equal(metric(html, 'participation-amount'), '—'); assert.equal(metric(html, 'own-tickets'), '—');
  assert.doesNotMatch(html, /No ranked accounts yet|No valid tickets yet/);
  assert.match(html, phase === 'loading' ? /Loading / : /Data is not synced/);
});
test('behind round, board and ticket snapshots disclose their independent freshness', async t => {
  const h = await setup(t); h.buy('later', '1', 'bob');
  h.controller.refresh(); await flush();
  const html = render(h.controller.snapshot(), h.controller);
  assert.equal(metric(html, 'participation-amount'), '6');
  assert.match(html, /Round not synced/); assert.match(html, /Leaderboard not synced/); assert.match(html, /Tickets not synced/);
  assert.match(html, /Manual refresh does not trigger background sync/);
});
test('unimplemented draw and PLAY remain explicit labels, never claim or execute actions', async t => {
  const h = await setup(t), html = render(h.state, h.controller);
  assert.match(html, /Cash prize/); assert.match(html, /PLAY rewards/);
  assert.equal((html.match(/Not implemented/g) || []).length, 2);
  assert.doesNotMatch(html, /href="\/(results|paywall|lucky-draw|api\/spins)|winning probability|claim button/);
  assert.match(html, /The participation total is unsettled/); assert.match(html, /not a claimable prize/);
});
test('V8 browser bundle excludes Demo storage, wallets, database, server code and purchase controller', async () => {
  const result = await build({ entryPoints: ['src/components/local-v8/view.tsx'], bundle: true, platform: 'browser', write: false,
    metafile: true, jsx: 'automatic', loader: { '.css': 'empty' }, external: ['react', 'next/image'], logLevel: 'silent' });
  const paths = Object.keys(result.metafile.inputs).join('\n');
  assert.doesNotMatch(paths, /src\/server\/|lib\/playpot\/|local-purchase-controller|wagmi|rainbowkit|x402|node-postgres/);
  assert.match(paths, /local-view-controller/);
});

test('English disconnect warning retains the explicit retry action without restoring private data', async t => {
  const h = await viewHarness(); let cookie;
  const controller = new LocalViewController(async body => {
    if (body.op === 'disconnect') throw Error('Simulated disconnect transport failure');
    const response = await h.service.handle(body, cookie);
    if (response.cookie !== undefined) cookie = sessionCookieName + '=' + response.cookie;
    return response.body;
  });
  t.after(() => { controller.stop(); h.service.close(); });
  controller.start(); await flush(); await controller.connect(testCode); await flush();
  await controller.disconnect();
  const state = controller.snapshot(), html = render(state, controller);
  assert.equal(state.status, 'disconnected');
  assert.equal(state.session, null);
  assert.equal(state.leaderboard.value, null);
  assert.match(html, /Disconnection could not be confirmed/);
  assert.match(html, /<button[^>]*>Try disconnecting again<\/button>/);
  assert.equal(metric(html, 'participation-amount'), '—');
  assert.equal(metric(html, 'own-tickets'), '—');
});
