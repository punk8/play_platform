import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const OWN = 'src/adapters/pol-reward-engine/';
const ALLOWED_BARE = new Set(['viem']);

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

test('RI01 the engine imports nothing but itself and viem, and stays pure', async () => {
  const visited = new Set();
  const ownFiles = (await readdir(path.join(root, OWN))).filter(name => name.endsWith('.ts')).map(name => `${OWN}${name}`);
  assert.deepEqual(ownFiles.sort(), [`${OWN}index.ts`, `${OWN}report.ts`, `${OWN}snapshot.ts`]);
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(relative.startsWith(OWN), `Unreviewed dependency: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    assert.doesNotMatch(source, /\p{Script=Han}/u);
    assert.doesNotMatch(source, /\bMath\./, 'no floating-point helpers');
    assert.doesNotMatch(source, /\bNumber\s*\(/, 'no number coercion');
    assert.doesNotMatch(source, /\.toFixed\s*\(|\b(?:eval|parseInt|parseFloat)\s*\(/);
    assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
    assert.doesNotMatch(source, /\b(?:connect|query|execute|dispatch|publish|sendTransaction|persist|save|write|mint|burn|transfer)\s*\(/);
    assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
    for (const specifier of importsOf(source)) {
      if (!specifier.startsWith('.')) {
        assert.ok(ALLOWED_BARE.has(specifier), `Unreviewed package: ${specifier}`);
        continue;
      }
      await visit(await resolveImport(relative, specifier));
    }
  }
  for (const file of ownFiles) await visit(file);
  const index = await readFile(path.join(root, `${OWN}index.ts`), 'utf8');
  const viemImport = index.match(/import \{([^}]+)\} from 'viem'/);
  assert.ok(viemImport, 'viem is imported by name');
  const names = viemImport[1].split(',').map(name => name.trim().replace(/^type\s+/, '')).filter(Boolean).sort();
  assert.deepEqual(names, ['Hex', 'encodeAbiParameters', 'keccak256', 'stringToHex'], 'only hashing and ABI encoding');
});

test('RI02 no application code consumes the engine yet, and the CLI is a thin shell', async () => {
  const pattern = /pol-reward-engine|computeEpochRewards|buildMerkleTree|buildEpochSnapshot/;
  async function scan(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      const relative = path.relative(root, target);
      if (entry.isDirectory()) {
        if (relative !== path.normalize(OWN.slice(0, -1))) await scan(target);
      } else if (/\.(?:ts|tsx|js|mjs|cjs|json)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), pattern, `Unexpected consumer: ${relative}`);
      }
    }
  }
  for (const folder of ['src/app', 'src/components', 'src/lib', 'src/modules', 'scripts', 'public']) {
    try {
      await scan(path.join(root, folder));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'), pattern);
  const cli = await readFile(path.join(root, 'verification/run-pol-engine.ts'), 'utf8');
  assert.deepEqual(
    importsOf(cli).sort(),
    ['../src/adapters/pol-reward-engine/index', '../src/adapters/pol-reward-engine/report', 'node:fs'].sort(),
  );
  assert.match(cli, /process\.exitCode/);
  assert.doesNotMatch(cli, /BigInt\s*\(/, 'the CLI does no arithmetic');
});

test('RI03 the shared vectors come from an independent generator and every root is bound to a chain and a distributor', async () => {
  const fixtures = path.join(root, '../x402/test/fixtures');
  const generator = await readFile(path.join(fixtures, 'pol-engine-vectors.py'), 'utf8');
  assert.doesNotMatch(generator, /play402_FE|node_modules|subprocess|viem/, 'no shared code with the TypeScript engine');
  assert.match(generator, /def keccak256/);
  const vectors = JSON.parse(await readFile(path.join(fixtures, 'pol-engine-vectors.json'), 'utf8'));
  assert.match(vectors.generator, /Python/);
  assert.equal(vectors.engineVersion, 'pol-engine-v2');
  const versions = new Set(vectors.vectors.map(vector => vector.input.engineVersion));
  assert.deepEqual([...versions].sort(), ['pol-engine-v1', 'pol-engine-v2'], 'both versions are pinned by the independent generator');
  for (const vector of vectors.vectors) {
    assert.match(vector.expected.snapshotHash, /^0x[0-9a-f]{64}$/);
    assert.equal(vector.input.chainId, vectors.chainId);
    assert.equal(vector.input.distributor, vectors.addresses.distributor);
    for (const r of vector.expected.roots) assert.match(r.merkleRoot, /^0x[0-9a-f]{64}$/);
  }
});
