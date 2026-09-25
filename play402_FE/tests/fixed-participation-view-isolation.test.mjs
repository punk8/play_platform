import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

test('fixed view memory closure stays isolated with only its dedicated PG adapter consumers', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const prefix = 'src/server/fixed-participation-view/';
  const approved = new Set([
    'src/adapters/index-participation-capture/index.ts',
    'src/adapters/index-participation-pages/index.ts',
    'src/adapters/index-source-diagnostics/index.ts',
    'src/adapters/index-source-diagnostics/values.ts',
    'src/modules/foundation/context.ts',
    'src/modules/foundation/validation.ts',
    'src/modules/foundation/references.ts',
    'src/modules/foundation/money.ts',
  ]);
  const visited = new Set();
  async function visit(relative) {
    if (visited.has(relative)) return;
    visited.add(relative);
    assert.ok(relative.startsWith(prefix) || approved.has(relative), relative);
    const source = await readFile(path.join(root, relative), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setInterval|setTimeout|XMLHttpRequest|WebSocket|require|process)\s*[.(]/);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (imported.fileName === 'node:crypto') {
        assert.ok(relative.startsWith(prefix), relative);
        continue;
      }
      assert.ok(imported.fileName.startsWith('.'), imported.fileName);
      const target = /\.[cm]?[jt]sx?$/.test(imported.fileName) ? imported.fileName : `${imported.fileName}.ts`;
      await visit(path.relative(root, path.resolve(root, path.dirname(relative), target)));
    }
  }
  await visit(`${prefix}index.ts`);
  assert.ok(visited.has('src/adapters/index-participation-capture/index.ts'));
  assert.ok(visited.has('src/adapters/index-participation-pages/index.ts'));
  assert.ok(visited.has('src/adapters/index-source-diagnostics/values.ts'));
  async function inspectConsumers(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (target === path.resolve(root, prefix)) continue;
      if (target === path.join(root, 'src/server/fixed-participation-pg/pg-store.ts') ||
          target === path.join(root, 'src/server/fixed-participation-pg/migrate.ts') ||
          target === path.join(root, 'src/server/fixed-participation-pg/schema.ts')) continue;
      if (entry.isDirectory()) await inspectConsumers(target);
      else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        assert.doesNotMatch(await readFile(target, 'utf8'), /fixed-participation-view/, target);
      }
    }
  }
  await inspectConsumers(path.join(root, 'src'));
});
