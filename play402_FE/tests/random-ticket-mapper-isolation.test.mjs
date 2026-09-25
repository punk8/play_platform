import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('RI01 random ticket mapper has only reviewed pure dependencies and no application consumer outside the reviewed drand draw rehearsal', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const prefix = 'src/adapters/random-ticket-mapper/';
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
    assert.ok(relative.startsWith(prefix) || approved.has(relative), `Unreviewed mapper dependency: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes|randomUUID|crypto\.getRandomValues)\s*\(/);
    if (relative.startsWith(prefix)) {
      assert.doesNotMatch(source, /\p{Script=Han}/u);
      assert.doesNotMatch(source, /\bMath\.(?:floor|round|ceil|trunc|pow)\s*\(/);
      assert.doesNotMatch(source, /\b(?:initialize|apply|advance|compareAndSwap|connect|query|execute|dispatch|publish|sendTransaction|persist|save|write)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+(?:Date|Function|Promise|Worker)\s*\(/);
      assert.doesNotMatch(source, /\b(?:eval|Number|parseInt|parseFloat)\s*\(/);
      assert.doesNotMatch(source, /['"]use (?:client|server)['"]/);
      assert.doesNotMatch(source, /\bwinner\b|accountId|ticketSetDigest|requestId/i);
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
  for (const file of approved) assert.ok(visited.has(file), `Expected reviewed mapper dependency: ${file}`);
  for (const entry of await readdir(path.resolve(root, prefix), { withFileTypes: true })) {
    if (entry.name.endsWith('.ts')) assert.ok(visited.has(`${prefix}${entry.name}`), `Unreviewed module file: ${entry.name}`);
    assert.equal(entry.isDirectory(), false, 'Nested unreviewed mapper modules are not permitted.');
  }
  const pattern = /random-ticket-mapper|mapRandomToTicket|RandomTicketMapperError/;
  async function consumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.resolve(root, prefix)) continue;
      // The drand draw rehearsal is the one reviewed consumer; tests/drand-draw-isolation.test.mjs bounds it.
      if (target === path.resolve(root, 'src/adapters/drand-draw-rehearsal')) continue;
      if (entry.isDirectory()) await consumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), pattern, `Unexpected mapper consumer: ${target}`);
      }
    }
  }
  for (const folder of ['src', 'scripts', 'public']) await consumers(path.join(root, folder));
  assert.doesNotMatch(await readFile(path.join(root, 'package.json'), 'utf8'), pattern);
});
