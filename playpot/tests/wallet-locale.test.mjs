import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/**
 * RainbowKit's connect and account dialogs are translated, and without a `locale` they follow the browser's
 * language: in a Chinese-language browser the dialog that every "Connect wallet" button opens read "Connect wallet",
 * "Copy address" and "Disconnect" in Chinese while the rest of the site was English. The site is English, so the
 * dialogs are pinned to English wherever the provider is mounted.
 */
test('WL01 every RainbowKitProvider pins the wallet dialogs to English', () => {
  const mounts = walk(SRC).filter(file => /<RainbowKitProvider\b/.test(readFileSync(file, 'utf8')));
  assert.ok(mounts.length >= 1, 'the wallet provider is mounted somewhere');
  for (const file of mounts) {
    const source = readFileSync(file, 'utf8');
    for (const tag of source.match(/<RainbowKitProvider\b[^>]*>/g) ?? []) {
      assert.match(tag, /\blocale="en-US"/, `${file}: ${tag}`);
    }
  }
});
