import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { ESLint } from 'eslint';
import { createRequire } from 'node:module';

const source = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const quiet = { log() {}, error() {}, warn() {} };

async function sandbox(path, modules, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(await source(path), { fileName: path, compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const completion = vm.runInNewContext(code, {
    exports, module: { exports }, console: quiet, process: { env: {}, argv: [] },
    fetch() { throw Error('External requests are forbidden in this test'); },
    require(name) {
      assert.ok(Object.hasOwn(modules, name), 'Unexpected module: ' + name);
      return modules[name];
    }, ...globals,
  }, { filename: path, timeout: 2000 });
  return { exports, completion };
}

test('scoped legacy maintenance passes existing lint rules without suppressions', async () => {
  const results = await new ESLint().lintFiles(['src/legacy/home-page.tsx', 'verification/compose.cjs']);
  assert.deepEqual(results.flatMap(result => result.messages.map(message => ({
    rule: message.ruleId, line: message.line, message: message.message,
  }))), []);
});

test('omitting the unused legacy state binding retains hook slots, initialization, timers and cleanup', async () => {
  const values = [], effects = [], timers = [], cleared = [];
  const jsx = (type, props) => ({ type: typeof type === 'string' ? type : 'component', props });
  const h = await sandbox('src/legacy/home-page.tsx', {
    react: { useState(initial) { const index = values.length; values.push(typeof initial === 'function' ? initial() : initial);
      return [values[index], next => { values[index] = typeof next === 'function' ? next(values[index]) : next; }]; },
    useEffect(effect) { effects.push(effect); } },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '@rainbow-me/rainbowkit': { ConnectButton() {} },
    'next/link': { default() {} }, 'next/image': { default() {} },
    '@/config/contracts': { JACKPOT_CONFIG: { enabled: false }, CONTRACT_CONFIG: { p402TokenAddress: 'test-token' },
      getJackpotTimeRemaining: () => 65000, hasJackpotEnded: () => false, isJackpotActive: () => false },
  }, { Math: Object.assign(Object.create(Math), { random: () => 0.5 }),
    setInterval(fn, delay) { timers.push({ fn, delay }); return timers.length; }, clearInterval(id) { cleared.push(id); } });
  const tree = h.exports.default();
  assert.equal(tree.type, 'div');
  assert.deepEqual(values, [145, 65000, false]);
  const cleanup = effects.map(effect => effect());
  assert.deepEqual(timers.map(timer => timer.delay), [1000, 3000]);
  timers.forEach(timer => timer.fn());
  assert.deepEqual(values, [142, 65000, false]);
  cleanup.forEach(fn => fn());
  assert.deepEqual(cleared, [1, 2]);
});

test('screenshot composition preserves its file plan and image operations without touching real files', async () => {
  const reads = [], writes = [], operations = [];
  function sharp(input) {
    operations.push(['input', typeof input === 'object' ? plain(input) : input]);
    const image = {};
    for (const name of ['resize', 'composite', 'png', 'extract']) image[name] = (...args) => { operations.push([name, plain(args)]); return image; };
    image.toBuffer = async () => 'test-image-buffer';
    image.toFile = async path => { writes.push(path); return { size: 1 }; };
    return image;
  }
  const fakeFs = { readFileSync(path) { reads.push(path); return JSON.stringify([{ i: 0, y: 0, w: 1440, h: 900, total: 3230 }]); } };
  const h = await sandbox('verification/compose.cjs', {
    fs: fakeFs, 'node:fs': fakeFs,
    '../node_modules/.pnpm/sharp@0.35.3_@types+node@20.19.23/node_modules/sharp': Object.assign(sharp, { default: sharp }),
    '../node_modules/.pnpm/sharp@0.35.3_@types+node@20.19.23/node_modules/sharp/dist/index.cjs': { default: sharp },
  }, { process: { argv: ['node', 'compose.cjs', 'test-quality'] } });
  await h.completion;
  assert.deepEqual(reads, ['verification/parts-test-quality.json']);
  assert.deepEqual(writes, ['home-desktop', 'comparison', 'hero', 'purchase', 'steps-rewards', 'board-footer'].map(name => `verification/${name}-test-quality.png`));
  assert.deepEqual(operations.find(row => row[0] === 'resize'), ['resize', [1440, 900, { fit: 'fill' }]]);
  assert.equal(operations.filter(row => row[0] === 'extract').length, 8);
  assert.equal(operations.filter(row => row[0] === 'composite').length, 6);
});

test('the explicit Sharp import resolves to the same installed CommonJS export and renders in memory', async () => {
  const original = createRequire(import.meta.url)('../node_modules/.pnpm/sharp@0.35.3_@types+node@20.19.23/node_modules/sharp');
  const { default: imported } = await import('../node_modules/.pnpm/sharp@0.35.3_@types+node@20.19.23/node_modules/sharp/dist/index.cjs');
  assert.equal(imported, original);
  const buffer = await imported({ create: { width: 2, height: 2, channels: 3, background: '#fff' } }).png().toBuffer();
  const metadata = await imported(buffer).metadata();
  assert.equal(metadata.width, 2);
  assert.equal(metadata.height, 2);
  assert.equal(metadata.format, 'png');
});
