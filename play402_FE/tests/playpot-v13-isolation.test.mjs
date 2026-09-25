import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const MODULES = ['cash-split', 'play-reward', 'season-budget'];

test('PI01 the v1.3 calculators stay pure, reviewed and without application consumers', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const prefixes = MODULES.map(name => `src/adapters/${name}/`);
  const approved = new Set([
    'src/adapters/mock/values.ts',
    'src/modules/foundation/context.ts',
    'src/modules/foundation/money.ts',
    'src/modules/foundation/references.ts',
    'src/modules/foundation/validation.ts',
  ]);
  const owned = relative => prefixes.some(prefix => relative.startsWith(prefix));
  const visited = new Set();

  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(owned(relative) || approved.has(relative), `Unreviewed dependency: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    if (owned(relative)) {
      assert.doesNotMatch(source, /\p{Script=Han}/u);
      assert.doesNotMatch(source, /\bMath\.(?:floor|round|ceil|trunc|pow)\s*\(/, 'no floating-point rounding');
      assert.doesNotMatch(source, /\b(?:eval|parseInt|parseFloat)\s*\(/);
      assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
      // These modules compute; they never decide a winner, request randomness or persist.
      assert.doesNotMatch(source, /\bwinner\b|\brequestId\b|\bticketSetDigest\b|\brandom(?!BasisPoints)/i);
      assert.doesNotMatch(source, /\b(?:connect|query|execute|dispatch|publish|sendTransaction|persist|save|write|mint|burn|transfer)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
    }
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (imported.fileName === 'node:crypto') {
        assert.equal(relative, 'src/adapters/mock/values.ts');
        continue;
      }
      assert.ok(imported.fileName.startsWith('.'), `Unreviewed external dependency: ${imported.fileName}`);
      const file = /\.[cm]?[jt]sx?$/.test(imported.fileName) ? imported.fileName : `${imported.fileName}.ts`;
      await visit(path.relative(root, path.resolve(root, path.dirname(relative), file)));
    }
  }

  for (const prefix of prefixes) await visit(`${prefix}index.ts`);

  for (const prefix of prefixes) {
    for (const entry of await readdir(path.resolve(root, prefix), { withFileTypes: true })) {
      if (entry.name.endsWith('.ts')) assert.ok(visited.has(`${prefix}${entry.name}`), `Unreviewed file: ${entry.name}`);
      assert.equal(entry.isDirectory(), false, 'Nested modules are not permitted.');
    }
  }

  // The three modules must not reference each other: each stays independently reviewable.
  for (const prefix of prefixes) {
    const source = await readFile(path.join(root, `${prefix}index.ts`), 'utf8');
    for (const other of MODULES) {
      if (prefix.includes(other)) continue;
      assert.doesNotMatch(source, new RegExp(other), `${prefix} must not depend on ${other}`);
    }
  }

  const pattern = /cash-split|play-reward|season-budget|splitRoundCash|allocateRoundRewards|roundCap|openSeason|confirmRound|transferToFdn/;
  const moduleDirs = new Set(prefixes.map(prefix => path.resolve(root, prefix)));
  async function consumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (moduleDirs.has(target)) continue;
      if (entry.isDirectory()) await consumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), pattern, `Unexpected consumer: ${target}`);
      }
    }
  }
  for (const folder of ['src', 'scripts', 'public']) await consumers(path.join(root, folder));
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'), pattern);
});

test('PI02 the vector file is the independently generated one these tests were reviewed against', async () => {
  const raw = await readFile(new URL('./playpot-v13-vectors.json', import.meta.url), 'utf8');
  const vectors = JSON.parse(raw);
  assert.equal(vectors.schemaVersion, 1);
  assert.equal(vectors.rulesVersion, 'playpot-v1.3-20260909');
  assert.match(vectors.generator, /Independent Python 3/);
  assert.equal(vectors.constants.totalSupply, '4020000');
  assert.equal(vectors.constants.genesisBudget, '578880');
  const kinds = new Set(vectors.cases.map(c => c.kind));
  for (const kind of ['reward', 'cash', 'season', 'halving', 'threshold', 'lp']) {
    assert.ok(kinds.has(kind), `Expected ${kind} vectors`);
  }
  const generator = await readFile(new URL('./playpot-v13-vectors.py', import.meta.url), 'utf8');
  assert.doesNotMatch(generator, /import\s+(?:cash|play_reward|season)/, 'the generator must not import the modules');
  assert.match(generator, /does not import, execute or mirror the TypeScript modules/);
});
