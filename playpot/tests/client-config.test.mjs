import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Browser code must not read the environment. Next.js inlines `process.env.NEXT_PUBLIC_X` only when it is written
 * out in full; a lookup by name (`process.env[name]`) is left alone and reads nothing in the browser. That is how
 * every wallet action once ended up aimed at chain 0 and an empty address while every server-rendered read worked.
 * The chain, the RPC, the explorer and the contract addresses now reach the browser as `usePublicConfig()`, read by
 * the server at request time; these tests walk everything a client component can import and hold that line.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');

function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

function isClient(source) {
  return /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*['"]use client['"]/.test(source);
}

/** Runtime imports only: `import type` and `export type` are erased and never reach the bundle. */
function runtimeImports(source) {
  const out = [];
  for (const match of source.matchAll(/^\s*(import|export)\s+(?!type\b)([^'";]*?)\s*from\s*['"]([^'"]+)['"]/gm)) out.push(match[3]);
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) out.push(match[1]);
  return out;
}

function resolveImport(from, specifier) {
  let base;
  if (specifier.startsWith('@/')) base = join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) base = resolve(dirname(from), specifier);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function clientGraph() {
  const files = walk(SRC);
  const entries = files.filter(file => isClient(readFileSync(file, 'utf8')));
  const seen = new Map();
  const queue = entries.map(file => [file, null]);
  while (queue.length) {
    const [file, via] = queue.shift();
    if (seen.has(file)) continue;
    seen.set(file, via);
    for (const specifier of runtimeImports(readFileSync(file, 'utf8'))) {
      const target = resolveImport(file, specifier);
      if (target && !seen.has(target)) queue.push([target, file]);
    }
  }
  return { entries, reachable: seen };
}

const name = file => relative(ROOT, file);

test('CC01 no module a client component can import reads the environment by name', () => {
  const { entries, reachable } = clientGraph();
  assert.ok(entries.length >= 10, `found ${entries.length} client components`);
  const offenders = [...reachable.keys()].filter(file => /process\.env\s*\[/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders.map(name), [], 'dynamic environment reads are invisible in the browser');
});

test('CC02 the chain, RPC, explorer and contract addresses reach the browser only through the public config', () => {
  const { reachable } = clientGraph();
  const offenders = [];
  for (const file of reachable.keys()) {
    const source = readFileSync(file, 'utf8');
    if (/process\.env\.NEXT_PUBLIC_(?:PLATFORM_(?!SITE_URL)|ROLLPOT_(?!URL))/.test(source)) offenders.push(`${name(file)} reads chain settings from the build`);
  }
  for (const server of ['src/lib/platform/config.ts', 'src/lib/rollpot/config.ts']) {
    const via = reachable.get(join(ROOT, server));
    if (reachable.has(join(ROOT, server))) offenders.push(`${server} is imported by browser code (via ${via ? name(via) : 'an entry'})`);
  }
  assert.deepEqual(offenders, []);
});

test('CC03 the wallet Providers are mounted once, in the root layout, with the request-time configuration', () => {
  const mounts = walk(SRC).flatMap(file => {
    const source = readFileSync(file, 'utf8');
    return [...source.matchAll(/<Providers\b([^>]*)>/g)].map(match => ({ file: name(file), attributes: match[1] }));
  });
  // One JSX mount for the whole site (the provider module and comments only name it): a connection carries across
  // pages, and the top bar shows the same wallet the panels use.
  const jsx = mounts.filter(mount => mount.file.endsWith('.tsx') && mount.file !== 'src/components/site/providers.tsx');
  assert.deepEqual(jsx.map(mount => mount.file), ['src/app/layout.tsx']);
  for (const mount of mounts) assert.match(mount.attributes, /config=\{publicConfig\(\)\}/, `${mount.file} mounts Providers without the public config`);
});

test('CC04 the wallet knows the platform chain whenever one is configured', () => {
  const providers = readFileSync(join(SRC, 'components/site/providers.tsx'), 'utf8');
  assert.match(providers, /robinhoodChain\(config\.chainId, config\.rpcUrl, config\.explorerUrl\)/);
  assert.match(providers, /const chains = platformChain \? \[platformChain,/);
  assert.doesNotMatch(providers, /process\.env/);
  // The server renders with the same chains and no wallet connectors: WalletConnect's storage needs the browser.
  assert.match(providers, /if \(typeof window === 'undefined'\) \{\n\s+return createConfig\(\{ chains, [^}]*connectors: \[\]/);
});
