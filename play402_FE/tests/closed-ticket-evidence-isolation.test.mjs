import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('CEI01 closed ticket evidence has only reviewed replay dependencies and its isolated freeze fixture consumer', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const prefix = 'src/adapters/closed-ticket-evidence/';
  const approved = new Set([
    'src/adapters/mock/asset-genesis.ts',
    'src/adapters/mock/participation-ledger.ts',
    'src/adapters/mock/participation-values.ts',
    'src/adapters/mock/snapshot-store.ts',
    'src/adapters/mock/values.ts',
    'src/adapters/mock/virtual-clock.ts',
    'src/modules/foundation/context.ts',
    'src/modules/foundation/money.ts',
    'src/modules/foundation/references.ts',
    'src/modules/foundation/validation.ts',
  ]);
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(relative.startsWith(prefix) || approved.has(relative), `Unreviewed evidence dependency: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    if (relative.startsWith(prefix)) {
      assert.doesNotMatch(source, /\p{Script=Han}/u);
      assert.doesNotMatch(source, /\b(?:initialize|apply|advance|compareAndSwap|interruptNextCommit|connect|query|execute|dispatch|publish|sendTransaction)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
      assert.doesNotMatch(source, /\b(?:eval|Number|parseInt|parseFloat)\s*\(/);
      assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
    }
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (imported.fileName === 'node:crypto') {
        assert.equal(relative, 'src/adapters/mock/values.ts');
        assert.match(source, /import\s*\{\s*createHash\s*\}\s*from\s*['"]node:crypto['"]/);
        continue;
      }
      assert.ok(imported.fileName.startsWith('.'), `Unreviewed external dependency: ${imported.fileName}`);
      const file = /\.[cm]?[jt]sx?$/.test(imported.fileName) ? imported.fileName : `${imported.fileName}.ts`;
      await visit(path.relative(root, path.resolve(root, path.dirname(relative), file)));
    }
  }
  await visit(`${prefix}index.ts`);
  for (const file of approved) assert.ok(visited.has(file), `Expected reviewed replay dependency: ${file}`);
  for (const entry of await readdir(path.resolve(root, prefix), { withFileTypes: true })) {
    if (entry.name.endsWith('.ts')) assert.ok(visited.has(`${prefix}${entry.name}`), `Unreviewed module file: ${entry.name}`);
    assert.equal(entry.isDirectory(), false, 'Nested unreviewed evidence modules are not permitted.');
  }
  async function consumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.resolve(root, prefix)) continue;
      if (target === path.join(root, 'src/adapters/round-freeze-fixture/index.ts')) continue;
      // The drand draw rehearsal names the evidence's execution kind as data; tests/drand-draw-isolation.test.mjs forbids it importing this module.
      if (target === path.resolve(root, 'src/adapters/drand-draw-rehearsal')) continue;
      if (entry.isDirectory()) await consumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'),
          /closed-ticket-evidence|inspectClosedTicketEvidence|locateClosedTicket/,
          `Unexpected evidence consumer: ${target}`);
      }
    }
  }
  for (const folder of ['src', 'scripts', 'public']) await consumers(path.join(root, folder));
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'),
    /closed-ticket-evidence|inspectClosedTicketEvidence|locateClosedTicket/);
});
