import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STAGE5_SCAN_LIMIT, bondView } from '../src/lib/platform/stage5.ts';
import { PLATFORM_NAV } from '../src/lib/platform/view.ts';
import { bondAbi, bondWriteAbi, issuanceAbi } from '../src/lib/platform/abi.ts';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('S5-01 with nothing deployed the page says it is not open, and says why', () => {
  const view = bondView(null, null);
  assert.equal(view.state, 'not-open');
  // The message has to name the reason, because an empty table reads as "a live market with nothing in it".
  assert.match(view.message, /stage 5/i);
  assert.match(view.message, /depth/i);
  assert.match(view.message, /thirty days|30 days/i);
  assert.match(view.message, /nothing here is a forecast/i);
});

test('S5-02 a chain that cannot be read gives no figures rather than stale ones', () => {
  const config = { chainId: 46630, rpcUrl: '', explorerUrl: '', bonds: '0x1', issuance: '0x2' };
  const view = bondView(config, null, 'the node refused');
  assert.equal(view.state, 'unreadable');
  assert.equal(view.message, 'the node refused');
  const fallback = bondView(config, null);
  assert.match(fallback.message, /stale/i);
});

test('S5-03 a published quote and a missing one are different things a reader can tell apart', () => {
  const state = {
    blockNumber: 1, sellingPaused: false, issuingPaused: false, guard: '900000000000000000',
    truncated: false,
    programs: [
      { programId: 1, quote: null },
      { programId: 2, quote: { referencePrice: '1', assetPrice: '1', observationWindow: 1, expiresAt: 1, expired: true } },
    ],
  };
  const view = bondView({ chainId: 1, rpcUrl: '', explorerUrl: '', bonds: '0x1', issuance: '0x2' }, state);
  assert.equal(view.state, 'ready');
  assert.equal(view.bond.programs[0].quote, null, 'never published');
  assert.equal(view.bond.programs[1].quote.expired, true, 'published but unusable');

  // And the page renders them as two different sentences, not one empty cell.
  const page = source('src/app/(platform)/bond/page.tsx');
  assert.match(page, /No quote published/);
  assert.match(page, /nothing can be bought at it/);
});

test('S5-04 the reads are bounded and a page never silently shows part of a list', () => {
  assert.equal(Number.isSafeInteger(STAGE5_SCAN_LIMIT) && STAGE5_SCAN_LIMIT > 0, true);
  const lib = source('src/lib/platform/stage5.ts');
  assert.match(lib, /Math\.min\(total, STAGE5_SCAN_LIMIT\)/, 'the scan is bounded');
  assert.match(lib, /truncated: total > scanned/, 'and the bound is reported');
  const page = source('src/app/(platform)/bond/page.tsx');
  assert.match(page, /rather than claiming to show them all/, 'and the page says so');
});

test('S5-05 the page reads only, and holds no write path', () => {
  const lib = source('src/lib/platform/stage5.ts');
  const page = source('src/app/(platform)/bond/page.tsx');
  for (const forbidden of ['writeContract', 'walletClient', 'sendTransaction', 'privateKey']) {
    assert.equal(lib.includes(forbidden), false, `stage5.ts must not ${forbidden}`);
    assert.equal(page.includes(forbidden), false, `the bond page must not ${forbidden}`);
  }
  // Every ABI entry it uses is a view.
  for (const item of [...bondAbi, ...issuanceAbi]) {
    if (item.type !== 'function') continue;
    assert.equal(item.stateMutability, 'view', `${item.name} is read-only`);
  }
});

test('S5-06 the page carries the claims the contracts actually make, not softer ones', () => {
  const page = source('src/app/(platform)/bond/page.tsx');
  assert.match(page, /A commitment is not a balance/, 'the sentence the Seat-principal rule turns on');
  assert.match(page, /there is no function that lowers it/i, 'the guard is an absence, not a policy');
  assert.match(page, /If any of the three is refused, none of them happened/, 'the one-transaction rule');
  assert.match(page, /a single floor is not the same as never diluting/, 'the disclosure the guard does not replace');
  assert.match(page, /Never paused/, 'vesting is not a lever');
});

test('S5-07 Bond sits in the navigation beside Treasury, where supply and commitments already live', () => {
  const labels = PLATFORM_NAV.map(item => item.label);
  const hrefs = PLATFORM_NAV.map(item => item.href);
  assert.equal(labels[labels.indexOf('Bond') - 1], 'Treasury');
  assert.equal(hrefs[hrefs.indexOf('/bond') - 1], '/treasury');
  assert.equal(hrefs[hrefs.length - 1], '/rollpot', 'and Rollpot stays last');
});

test('S5-08 the treasury page already shows complete supply and unminted commitments', () => {
  // Half of K5-3's acceptance was built by K1-7. This card verifies it rather than rebuilding it.
  const page = source('src/app/(platform)/treasury/page.tsx');
  assert.match(page, /Complete supply/);
  assert.match(page, /Committed, not minted/);
  assert.match(page, /committed, not minted/);
});

test('S5-09 a wallet sees its own positions, and the purchase and claim actions stay off until K5-3 is reversed', () => {
  const page = source('src/app/(platform)/bond/page.tsx');
  const panel = source('src/components/platform/bond-panel.tsx');
  // The page mounts the panel for a wallet's positions (P3-NAV-FULL section 3) and never turns its actions on.
  assert.match(page, /<BondPanel\b[^>]*\/>/);
  assert.doesNotMatch(page, /\bactions\b/, 'turning the wallet actions on is a decision, not a default');
  assert.match(panel, /actions = false/, 'the panel is read-only unless told otherwise');
  // Windows and quote expiries are judged by the chain's clock at the block read, not the reader's.
  assert.match(page, /now=\{view\.bond\.blockTimestamp\}/);
  assert.doesNotMatch(page, /Date\.now/);
  // The two writes live in their own ABI, which only the panel imports.
  assert.deepEqual(bondWriteAbi.map(item => item.name).sort(), ['claim', 'purchase']);
  assert.equal(bondAbi.some(item => item.name === 'purchase' || item.name === 'claim'), false);
  // A failed read and a long list are both said, never shown as a wallet holding nothing.
  assert.match(panel, /could not be read/);
  assert.match(panel, /rather than claiming to show them all/);
  const lib = source('src/lib/platform/stage5.ts');
  assert.match(lib, /for \(let id = total; id > total - scanned; id--\)/, 'newest first, so a purchase just made is read');
});
