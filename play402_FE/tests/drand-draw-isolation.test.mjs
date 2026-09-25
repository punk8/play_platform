import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const REHEARSAL = 'src/adapters/drand-draw-rehearsal/';
const TASK = 'src/adapters/drand-beacon-task/';
const FOUNDATION = [
  'src/adapters/mock/values.ts',
  'src/modules/foundation/context.ts',
  'src/modules/foundation/money.ts',
  'src/modules/foundation/references.ts',
  'src/modules/foundation/validation.ts',
];
const REHEARSAL_DEPENDENCIES = new Set([
  ...FOUNDATION,
  'src/modules/foundation/digest.ts',
  'src/adapters/drand-round-planner/index.ts',
  'src/adapters/random-ticket-mapper/index.ts',
]);
const TASK_DEPENDENCIES = new Set([...REHEARSAL_DEPENDENCIES, `${REHEARSAL}index.ts`]);
/** The only two files allowed to touch node:crypto, each importing createHash and nothing else. */
const DIGEST_HELPERS = new Set(['src/adapters/mock/values.ts', 'src/modules/foundation/digest.ts']);

/** Relative imports name a file (with or without extension) or a directory module's index.ts. */
async function resolveImport(fromRelative, fileName) {
  const base = path.resolve(root, path.dirname(fromRelative), fileName);
  if (/\.[cm]?[jt]sx?$/.test(fileName)) return path.relative(root, base);
  try {
    if ((await stat(base)).isDirectory()) return path.relative(root, path.join(base, 'index.ts'));
  } catch {
    // Not a directory: fall through to the file form.
  }
  return path.relative(root, `${base}.ts`);
}

async function closure(prefix, approved, extra) {
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(relative.startsWith(prefix) || approved.has(relative), `Unreviewed dependency of ${prefix}: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    if (relative.startsWith(prefix)) {
      assert.doesNotMatch(source, /\p{Script=Han}/u);
      assert.doesNotMatch(source, /\bMath\.(?:floor|round|ceil|trunc|pow)\s*\(/, 'no floating-point rounding');
      assert.doesNotMatch(source, /\b(?:eval|parseInt|parseFloat|Number)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
      assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
      assert.doesNotMatch(source, /https?:\/\//, 'no endpoint is baked in');
      // Neither module verifies a signature, pays, refunds or persists: the chain and other modules do.
      assert.doesNotMatch(source, /\b(?:pairing|verifySignature|payout|refund|persist|save|write|localStorage)\b/i);
      extra(source, relative);
    }
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (imported.fileName === 'node:crypto') {
        assert.ok(DIGEST_HELPERS.has(relative), `node:crypto outside the reviewed digest helpers: ${relative}`);
        assert.match(source, /import\s*\{\s*createHash\s*\}\s*from\s*['"]node:crypto['"]/);
        continue;
      }
      assert.ok(imported.fileName.startsWith('.'), `Unreviewed external dependency: ${imported.fileName}`);
      await visit(await resolveImport(relative, imported.fileName));
    }
  }
  await visit(`${prefix}index.ts`);
  for (const file of approved) assert.ok(visited.has(file), `Expected reviewed dependency of ${prefix}: ${file}`);
  for (const entry of await readdir(path.resolve(root, prefix), { withFileTypes: true })) {
    if (entry.name.endsWith('.ts')) assert.ok(visited.has(`${prefix}${entry.name}`), `Unreviewed file: ${entry.name}`);
    assert.equal(entry.isDirectory(), false, 'Nested modules are not permitted.');
  }
  return visited;
}

async function consumers(pattern, allowed) {
  const skip = allowed.map(item => path.resolve(root, item));
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (skip.includes(target)) continue;
      if (entry.isDirectory()) await walk(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), pattern, `Unexpected consumer: ${target}`);
      }
    }
  }
  for (const folder of ['src', 'scripts', 'public']) await walk(path.join(root, folder));
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'), pattern);
}

test('DX01 the rehearsal scene depends only on reviewed pure modules and never on the freeze fixture', async () => {
  const visited = await closure(REHEARSAL, REHEARSAL_DEPENDENCIES, source => {
    // The scene consumes freeze records as data; it must not reach into the authority that made them.
    assert.doesNotMatch(source, /from\s+['"][^'"]*(?:round-freeze-fixture|closed-ticket-evidence)/, 'records are consumed as data, never through the authority');
    assert.doesNotMatch(source, /MemoryRoundFreezeFixture|inspectClosedTicketEvidence|locateClosedTicket|RoundFreezeFixtureError|ClosedTicketEvidenceError/);
    assert.doesNotMatch(source, /\bfreeze-only-awaiting-provider\b/, 'the freeze-only scene is never upgraded from here');
    assert.match(source, /drand-bound-rehearsal-v1/);
    assert.match(source, /unmappable-final-no-redraw/);
    assert.match(source, /beacon-accepted-as-supplied; on-chain verification is authoritative/);
  });
  assert.ok(!visited.has('src/adapters/round-freeze-fixture/index.ts'));
});

test('DX02 the bounded task is straight-line code over the scene: no loops, no retries, no planner or mapper access', async () => {
  await closure(TASK, TASK_DEPENDENCIES, source => {
    assert.doesNotMatch(source, /\b(?:while|for|do)\s*[({]/, 'one fetch, one transition, no loop');
    assert.doesNotMatch(source, /\b(?:retry|retries|backoff|schedule|cron|interval)\b/i);
    assert.doesNotMatch(source, /drand-round-planner|planTarget|validateBeaconResponse|DrandPlannerError/);
    assert.doesNotMatch(source, /random-ticket-mapper|mapRandomToTicket|RandomTicketMapperError/);
    assert.match(source, /await transport\(request\.targetRound\);\n\s*\} catch \{/, 'the transport error is caught without being bound');
  });
});

test('DX03 consumers: only the task uses the scene, nothing uses the task, only the scene and the cron handler use the digest helper', async () => {
  await consumers(/drand-draw-rehearsal|openDrawScene|bindFreeze|receiveBeacon|fixResult|readSceneState|DrandDrawRehearsalError/, [REHEARSAL, TASK]);
  await consumers(/drand-beacon-task|runBeaconTask|DrandBeaconTaskError/, [TASK]);
  await consumers(/foundation\/digest|sha256Hex/, [REHEARSAL, 'src/adapters/drand-cron-handler', 'src/modules/foundation/digest.ts']);
  const digest = await readFile(path.join(root, 'src/modules/foundation/digest.ts'), 'utf8');
  assert.equal(digest.match(/export function/g).length, 1, 'digest.ts exports exactly one function');
});

test('DX04 the freeze-only scene and the evidence module are untouched, and the shared draw vectors are independent', async () => {
  const fixture = await readFile(path.join(root, 'src/adapters/round-freeze-fixture/index.ts'), 'utf8');
  assert.match(fixture, /'freeze-only-awaiting-provider'/);
  assert.doesNotMatch(fixture, /drand|rehearsal|beacon|randomness/i);
  const evidence = await readFile(path.join(root, 'src/adapters/closed-ticket-evidence/index.ts'), 'utf8');
  assert.doesNotMatch(evidence, /drand|rehearsal|beacon/i);

  const vectors = JSON.parse(await readFile(new URL('./drand-draw-vectors.json', import.meta.url), 'utf8'));
  assert.equal(vectors.schemaVersion, 1);
  assert.equal(vectors.beaconId, 'evmnet');
  assert.equal(vectors.algorithm, 'rejection-sampling-v1');
  assert.equal(vectors.randomWidthBits, 256);
  assert.match(vectors.generator, /Independent Python 3/);
  assert.equal(vectors.cases.length, 56);
  assert.equal(vectors.cases.filter(c => c.outcome === 'unmappable').length, 3);
  assert.deepEqual([...new Set(vectors.cases.map(c => c.round))].sort((a, b) => a - b), [1, 2, 1000, 20567059, 20567109, 20567149, 20567158]);
  const generator = await readFile(new URL('./drand-draw-vectors.py', import.meta.url), 'utf8');
  assert.doesNotMatch(generator, /drand-draw-rehearsal|drand-round-planner|random-ticket-mapper|DrandEvmnet|RandomTicketMapper/, 'the generator must not reference the modules it checks');
  const toml = await readFile(new URL('../../x402/foundry.toml', import.meta.url), 'utf8');
  assert.match(toml, /drand-draw-vectors\.json/, 'the contract suite reads the same vector file');
  const forgeTest = await readFile(new URL('../../x402/test/DrandDrawVectors.t.sol', import.meta.url), 'utf8');
  assert.match(forgeTest, /drand-draw-vectors\.json/);
  assert.match(forgeTest, /assertEq\(n, 56/);
});
