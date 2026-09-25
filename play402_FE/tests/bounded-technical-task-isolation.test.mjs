import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('BTI01 the technical task closure is finite and has no database network business or application consumer', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const prefix = 'src/server/bounded-technical-task/';
  const approved = new Set(['src/adapters/index-source-diagnostics/values.ts',
    'src/modules/foundation/context.ts', 'src/modules/foundation/validation.ts']);
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(relative.startsWith(prefix) || approved.has(relative), `Unapproved task dependency: ${relative}`);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setInterval|setTimeout|setImmediate|queueMicrotask|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    if (relative.startsWith(prefix)) {
      assert.doesNotMatch(source, /\b(?:Date\.now|performance\.now|Math\.random|randomBytes)\s*\(/);
      assert.doesNotMatch(source, /\bnew\s+Map\s*[(<]/);
      assert.doesNotMatch(source, /\p{Script=Han}/u);
    }
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (imported.fileName === 'node:crypto') {
        assert.equal(relative, `${prefix}config.ts`);
        continue;
      }
      assert.ok(imported.fileName.startsWith('.'), `Unapproved external import: ${imported.fileName}`);
      const file = /\.[cm]?[jt]sx?$/.test(imported.fileName) ? imported.fileName : `${imported.fileName}.ts`;
      await visit(path.relative(root, path.resolve(root, path.dirname(relative), file)));
    }
  }
  await visit(`${prefix}index.ts`);
  for (const file of approved) assert.ok(visited.has(file), `Expected reviewed validation dependency: ${file}`);
  for (const entry of await readdir(path.resolve(root, prefix), { withFileTypes: true })) {
    if (entry.name.endsWith('.ts')) assert.ok(visited.has(`${prefix}${entry.name}`), `Unreviewed module file: ${entry.name}`);
  }
  async function consumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.resolve(root, prefix)) continue;
      if (entry.isDirectory()) await consumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), /bounded-technical-task/, `Unexpected task consumer: ${target}`);
      }
    }
  }
  await consumers(path.join(root, 'src'));
  await consumers(path.join(root, 'scripts'));
});
