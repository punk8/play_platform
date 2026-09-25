import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// The pay-per-play pages from before the Playpot pivot (/paywall and /lucky-draw) signed a USDC transfer on Base
// mainnet and settled it through a facilitator. They were removed on 2026-09-24; the demo takes no real payment.
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

test('NP01 the legacy payment pages, their routes, their server actions and their middleware are gone', () => {
  for (const path of ['src/app/paywall', 'src/app/lucky-draw', 'src/app/api/lucky-draw', 'src/app/api/spins', 'src/app/actions.ts', 'src/middleware.ts', 'src/app/providers.tsx', 'src/app/route-providers.tsx']) {
    assert.equal(existsSync(join(ROOT, path)), false, `${path} still exists`);
  }
});

test('NP02 no shipped module imports a payment verification or settlement package', () => {
  const offenders = [];
  for (const dir of ['src/app', 'src/components', 'src/lib']) {
    for (const file of walk(join(ROOT, dir)).filter(path => /\.(ts|tsx|js|mjs)$/.test(path))) {
      const source = readFileSync(file, 'utf8');
      if (/from\s+['"](x402(\/[^'"]*)?|x402-next|@coinbase\/x402)['"]/.test(source)) offenders.push(relative(ROOT, file));
    }
  }
  assert.deepEqual(offenders, []);
});
