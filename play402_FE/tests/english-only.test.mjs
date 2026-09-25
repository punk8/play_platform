import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const documents = new Set(['.md', '.mdx', '.txt', '.tap', '.log', '.pdf', '.docx', '.pages']);
const textFiles = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.html', '.svg', '.json', '.yaml', '.yml', '.toml', '.sql', '.sol', '.sh', '.lock', '.example']);
const textNames = new Set(['.gitignore', '.gitmodules', '.npmrc', '.nvmrc', 'Dockerfile', 'Makefile']);
const generated = new Set(['node_modules', '.next', '.git', '.local', 'dist', 'build', 'cache', 'coverage']);

function containsHan(value) {
  return /\p{Script=Han}/u.test(value);
}

function decodeSourceEscapes(value) {
  return value.replace(/\\u\{([0-9a-f]{1,6})\}|\\u([0-9a-f]{4})|&#x([0-9a-f]+);|&#([0-9]+);/gi,
    (match, braced, fixed, hex, decimal) => {
      const code = decimal ? Number(decimal) : Number.parseInt(braced || fixed || hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
}

test('language guard detects Han characters and encoded forms without rejecting English typography', () => {
  assert.equal(containsHan(String.fromCodePoint(0x4e2d)), true);
  for (const encoded of ['\\' + 'u4e2d', '\\' + 'u{4e2d}', '&#' + 'x4e2d;', '&#' + '20013;']) {
    assert.equal(containsHan(decodeSourceEscapes(encoded)), true);
  }
  assert.equal(containsHan('Playpot · Tickets — 1 → 2'), false);
  assert.equal(containsHan(decodeSourceEscapes('&#8230;')), false);
});

test('maintained implementation, comments, tests and asset names contain no Han text', async () => {
  const issues = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), local = relative(root, path);
      // Historical reports are documentary evidence, not executable product content.
      if (generated.has(entry.name) || local === 'output' || local === 'x402/lib' || local === 'x402/vendor') continue;
      // Vendor handoff packages at the repository root (the Playpot 3D delivery) are user-provided documents with their own
      // build; the maintained copy of that scene lives in play402_FE/src/components/drum-3d and is scanned like any source.
      if (!local.includes('/') && local.startsWith('Playpot-3D-')) continue;
      if (entry.name.startsWith('.env') && entry.name !== '.env.example') continue;
      if (documents.has(extname(entry.name))) continue;
      if (containsHan(local)) issues.push({ path: local, kind: 'name' });
      if (entry.isDirectory()) { await visit(path); continue; }
      if (!entry.isFile() || (!textFiles.has(extname(entry.name)) && !textNames.has(entry.name))) continue;
      if (entry.name.endsWith('.tsbuildinfo')) continue;
      const lines = (await readFile(path, 'utf8')).split('\n');
      for (let index = 0; index < lines.length; index++) {
        if (containsHan(lines[index]) || containsHan(decodeSourceEscapes(lines[index]))) {
          issues.push({ path: local, line: index + 1, kind: 'text' });
        }
      }
    }
  }
  assert.equal(dirname(fileURLToPath(new URL('../package.json', import.meta.url))), join(root, 'play402_FE'));
  await visit(root);
  assert.deepEqual(issues, [], 'Translate implementation content; documentation and historical evidence are exempt.');
});
