import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('DI01 the drand planner is pure, reads no clock or network, and has no application consumer outside the reviewed drand draw rehearsal and fulfilment step', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const prefix = 'src/adapters/drand-round-planner/';
  const approved = new Set([
    'src/adapters/mock/values.ts',
    'src/modules/foundation/context.ts',
    'src/modules/foundation/money.ts',
    'src/modules/foundation/references.ts',
    'src/modules/foundation/validation.ts',
  ]);
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(relative.startsWith(prefix) || approved.has(relative), `Unreviewed dependency: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    if (relative.startsWith(prefix)) {
      assert.doesNotMatch(source, /\p{Script=Han}/u);
      assert.doesNotMatch(source, /\bMath\.(?:floor|round|ceil|trunc|pow)\s*\(/, 'no floating-point rounding on round arithmetic');
      assert.doesNotMatch(source, /\b(?:eval|parseInt|parseFloat|Number)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
      assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
      // The planner never verifies, signs, draws or decides: those belong to the chain and to other modules.
      assert.doesNotMatch(source, /\b(?:pairing|verifySignature|winner|accountId|ticketSetDigest|requestId)\b/i);
      assert.doesNotMatch(source, /https?:\/\//, 'no endpoint is baked into the pure planner');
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
  await visit(`${prefix}index.ts`);
  for (const entry of await readdir(path.resolve(root, prefix), { withFileTypes: true })) {
    if (entry.name.endsWith('.ts')) assert.ok(visited.has(`${prefix}${entry.name}`), `Unreviewed file: ${entry.name}`);
    assert.equal(entry.isDirectory(), false, 'Nested modules are not permitted.');
  }
  const pattern = /drand-round-planner|planTarget|validateBeaconResponse|DrandPlannerError/;
  async function consumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.resolve(root, prefix)) continue;
      // The drand draw rehearsal and the fulfilment step are the reviewed consumers; their own isolation tests bound them.
      if (target === path.resolve(root, 'src/adapters/drand-draw-rehearsal')) continue;
      if (target === path.resolve(root, 'src/adapters/drand-fulfilment-step')) continue;
      if (entry.isDirectory()) await consumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), pattern, `Unexpected consumer: ${target}`);
      }
    }
  }
  for (const folder of ['src', 'scripts', 'public']) await consumers(path.join(root, folder));
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'), pattern);
});

test('DI02 the shared round vectors are the independently generated file both sides read', async () => {
  const vectors = JSON.parse(await readFile(new URL('./drand-round-vectors.json', import.meta.url), 'utf8'));
  assert.equal(vectors.schemaVersion, 1);
  assert.equal(vectors.beaconId, 'evmnet');
  assert.match(vectors.generator, /Independent Python 3/);
  const generator = await readFile(new URL('./drand-round-vectors.py', import.meta.url), 'utf8');
  assert.doesNotMatch(generator, /drand-round-planner|DrandEvmnet/, 'the generator must not reference the modules it checks');
  const toml = await readFile(new URL('../../x402/foundry.toml', import.meta.url), 'utf8');
  assert.match(toml, /drand-round-vectors\.json/, 'the contract suite reads the same vector file');
});
