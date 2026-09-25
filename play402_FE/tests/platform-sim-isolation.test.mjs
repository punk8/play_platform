import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESIGN_VERSION, V13_RULES_VERSION } from './platform-sim/shared.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const OWN = 'tests/platform-sim/';
const APPROVED = new Set([
  'src/adapters/play-reward/index.ts',
  'src/adapters/cash-split/index.ts',
  'src/adapters/mock/values.ts',
  'src/modules/foundation/context.ts',
  'src/modules/foundation/money.ts',
  'src/modules/foundation/references.ts',
  'src/modules/foundation/validation.ts',
]);
const CALCULATION_MODULES = ['seat-share', 'genesis-coverage', 'pol-sensitivity', 'unlock-pressure', 'stress'];

async function resolveImport(fromRelative, specifier) {
  const base = path.posix.dirname(fromRelative);
  let target = path.posix.normalize(path.posix.join(base, specifier));
  if (!path.extname(target)) {
    try {
      const info = await stat(path.join(root, target));
      if (info.isDirectory()) target = `${target}/index.ts`;
      else return target;
    } catch {
      target = `${target}.ts`;
    }
  }
  return target;
}

function importsOf(source) {
  return [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
}

test('EI01 the simulator modules stay pure, reviewed and do not import each other', async () => {
  const visited = new Set();
  const ownFiles = (await readdir(path.join(root, OWN))).filter(name => name.endsWith('.ts')).map(name => `${OWN}${name}`);
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    const owned = relative.startsWith(OWN);
    assert.ok(owned || APPROVED.has(relative), `Unreviewed dependency: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    if (owned) {
      assert.doesNotMatch(source, /\p{Script=Han}/u);
      assert.doesNotMatch(source, /\bMath\./, 'no floating-point helpers');
      assert.doesNotMatch(source, /\bNumber\s*\(/, 'no number coercion');
      assert.doesNotMatch(source, /\.toFixed\s*\(|\b(?:eval|parseInt|parseFloat)\s*\(/);
      assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
      assert.doesNotMatch(source, /\b(?:connect|query|execute|dispatch|publish|sendTransaction|persist|save|write|mint|burn|transfer)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
    }
    for (const specifier of importsOf(source)) {
      if (!specifier.startsWith('.')) continue;
      await visit(await resolveImport(relative, specifier));
    }
  }
  for (const file of ownFiles) await visit(file);
  for (const name of CALCULATION_MODULES) {
    const source = await readFile(path.join(root, `${OWN}${name}.ts`), 'utf8');
    for (const other of CALCULATION_MODULES) {
      if (other !== name) assert.doesNotMatch(source, new RegExp(`['"]\\./${other}['"]`), `${name} must not import ${other}`);
    }
    assert.doesNotMatch(source, /['"]\.\/report['"]/, `${name} must not import the report`);
  }
});

test('EI02 nothing in the application consumes the simulator, and the CLI stays a thin shell', async () => {
  const pattern = /platform-sim|runSimulation|renderMarkdown|genesisCoverage|unlockPressureCurve|polEpochBudget|seatAllocation/;
  async function scan(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await scan(target);
      else if (/\.(?:ts|tsx|js|mjs|cjs|json)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), pattern, `Unexpected consumer: ${path.relative(root, target)}`);
      }
    }
  }
  for (const folder of ['src', 'scripts', 'public']) await scan(path.join(root, folder));
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'), pattern);
  const cli = await readFile(path.join(root, 'verification/run-platform-simulator.ts'), 'utf8');
  assert.deepEqual(importsOf(cli).sort(), ['../tests/platform-sim/report', 'node:fs'].sort());
  // The stress run's entry point is held to the same standard: a thin shell over one module.
  const stressCli = await readFile(path.join(root, 'verification/run-economic-stress.ts'), 'utf8');
  assert.deepEqual(importsOf(stressCli).sort(), ['../tests/platform-sim/stress', 'node:fs'].sort());
  assert.match(cli, /process\.exitCode/);
  assert.doesNotMatch(cli, /BigInt\s*\(/, 'the CLI does no arithmetic');
});

test('EI03 the example parameter file is labelled illustrative and every axis has at least two points', async () => {
  const example = JSON.parse(await readFile(path.join(root, 'verification/platform-simulator.example.json'), 'utf8'));
  assert.equal(example.status, 'illustrative');
  assert.match(example.label, /not decisions/);
  assert.equal(example.designVersion, DESIGN_VERSION);
  assert.equal(example.rulesVersion, V13_RULES_VERSION);
  function axes(value, trail) {
    if (Array.isArray(value)) {
      if (trail.endsWith('List')) assert.ok(value.length >= 2, `${trail} needs at least two points`);
      return;
    }
    if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) axes(child, key);
  }
  axes(example, '');
});
