import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { amountsForLiquidity, sqrtPriceX96AtTick } from '../src/adapters/platform-operator/v3-math.ts';
import { buildNavInput, checkNavConfig, decideNavEpoch, NavConfigError, NavPriceError } from '../src/adapters/platform-operator/nav.ts';
import { computeNAV } from '../src/adapters/nav-calculator/index.ts';

// The NAV publisher (K3-4) and the V3 arithmetic it values the protocol pool with.
const vectors = JSON.parse(readFileSync(new URL('../../x402/test/fixtures/tick-price-vectors.json', import.meta.url), 'utf8'));
const a = n => `0x${n.toString(16).padStart(40, '0')}`;
const USDG = a(0x51), WETH = a(0x52), POT = a(0x53), PLAY = a(0x54), TREASURY = a(0x7e), STRATEGY = a(0x57), NPM = a(0x3c), FEED = a(0xfe);

test('ON01 a tick is the same price here as in the contracts, to one part in 1e19', () => {
  for (const v of vectors.vectors) {
    const got = sqrtPriceX96AtTick(v.tick);
    const exact = BigInt(v.sqrtPriceX96);
    const diff = got > exact ? got - exact : exact - got;
    assert.ok(diff <= 1n + exact / 10n ** 19n, `tick ${v.tick}`);
  }
  assert.throws(() => sqrtPriceX96AtTick(887273), /outside/);
  assert.equal(sqrtPriceX96AtTick(0), 2n ** 96n);
});

test('ON02 what a position holds at a price', () => {
  const L = 10n ** 20n;
  const p = sqrtPriceX96AtTick(0);
  // Full range at price 1: the two sides hold (almost exactly) the same amount.
  const full = amountsForLiquidity(p, -887220, 887220, L);
  assert.ok(full.amount0 > 0n && full.amount1 > 0n);
  assert.ok(full.amount0 - full.amount1 < full.amount0 / 10n ** 5n + 1n && full.amount1 - full.amount0 < full.amount1 / 10n ** 5n + 1n);
  // Below the range everything is token0; above it, everything is token1.
  assert.equal(amountsForLiquidity(sqrtPriceX96AtTick(-1000), -600, 600, L).amount1, 0n);
  assert.equal(amountsForLiquidity(sqrtPriceX96AtTick(1000), -600, 600, L).amount0, 0n);
  assert.throws(() => amountsForLiquidity(p, 600, -600, L), /empty/);
});

test('ON03 one snapshot per closed epoch, after its grace, and a voided one is replaced', () => {
  assert.equal(decideNavEpoch({ currentEpoch: 1, epochEnd: 0, now: 100, graceSeconds: 60, snapshots: [] }).kind, 'none');
  assert.match(decideNavEpoch({ currentEpoch: 3, epochEnd: 1000, now: 1030, graceSeconds: 60, snapshots: [] }).reason, /waiting 60s/);
  const go = decideNavEpoch({ currentEpoch: 3, epochEnd: 1000, now: 1060, graceSeconds: 60, snapshots: [{ id: 1, epochId: 1, toBlock: 10, status: 'confirmed' }] });
  assert.deepEqual([go.kind, go.epochId], ['publish', 2]);
  const done = decideNavEpoch({ currentEpoch: 3, epochEnd: 1000, now: 5000, graceSeconds: 60, snapshots: [{ id: 2, epochId: 2, toBlock: 20, status: 'proposed' }] });
  assert.match(done.reason, /epoch 2 has snapshot #2 \(proposed\)/);
  const voided = decideNavEpoch({ currentEpoch: 3, epochEnd: 1000, now: 5000, graceSeconds: 60, snapshots: [{ id: 2, epochId: 2, toBlock: 20, status: 'voided' }] });
  assert.equal(voided.kind, 'publish', 'a voided snapshot is the publisher’s to replace');
});

const CONFIG = {
  algorithmVersion: 'nav-simplified-v1',
  holders: [TREASURY, STRATEGY],
  assets: [
    { address: USDG, symbol: 'USDG', decimals: 6, price: 'unit' },
    { address: WETH, symbol: 'WETH', decimals: 18, price: 'weth' },
    { address: a(0x55), symbol: 'WBTC', decimals: 8, price: { feed: FEED, decimals: 8, maxAgeSeconds: 90_000 } },
  ],
  includePol: true,
  strategies: [a(0xad)],
  liabilities: [{ label: 'sale-refunds', asset: USDG, symbol: 'USDG', decimals: 6, amount: '1000000000', price: 'unit' }],
  graceSeconds: 60,
};

function reads(overrides = {}) {
  return {
    chainId: 4663, epochId: 2, fromBlock: 100, toBlock: 200, blockTime: 1_900_000_000,
    excluded: { pot: POT, play: PLAY }, completeSupply: 8_000_000n * 10n ** 18n, unitDecimals: 6, unitAddress: USDG,
    unitPerWeth: { value: 2_730_680_000n, source: 'PotPriceOracle.unitPerWeth', at: 1_899_990_000 },
    feeds: { [FEED]: { answer: 65_000_00000000n, updatedAt: 1_899_950_000 } },
    balances: [
      { holder: TREASURY, asset: USDG, amount: 50_000_000_000n },
      { holder: STRATEGY, asset: USDG, amount: 10_000_000_000n },
      { holder: TREASURY, asset: WETH, amount: 10n ** 18n },
      { holder: TREASURY, asset: a(0x55), amount: 0n },
    ],
    pol: { tokenId: 7, token0: POT < WETH ? POT : WETH, token1: POT < WETH ? WETH : POT, amount0: POT < WETH ? 10n ** 24n : 10n ** 19n, amount1: POT < WETH ? 10n ** 19n : 10n ** 24n, venue: NPM },
    strategies: [{ adapter: a(0xad), value: 5_000_000_000n }],
    ...overrides,
  };
}

test('ON04 the calculator input: every balance, the pool\'s non-POT leg, strategies and liabilities, each with its price', () => {
  const input = buildNavInput(CONFIG, reads());
  // USDG from two holders is one line; the zero WBTC balance is left out.
  assert.deepEqual(input.holdings.map(h => h.symbol), ['USDG', 'WETH', `strategy:${a(0xad)}`]);
  assert.equal(input.holdings[0].amount, '60000000000');
  assert.equal(input.holdings[1].priceScaled, '2730680000');
  const result = computeNAV(input);
  // 60,000 + 2,730.68 + 5,000 + 10 WETH of the pool (27,306.8) - 1,000 of liabilities, in USDG atoms.
  const expected = 60_000_000_000n + 2_730_680_000n + 5_000_000_000n + 27_306_800_000n - 1_000_000_000n;
  assert.equal(result.netAssets, expected.toString());
  assert.equal(result.droppedLegs.length, 1, 'the POT leg of the pool was dropped');
  assert.match(result.droppedLegs[0].reason, /\$POT leg/);
  assert.equal(result.backingPerPot, ((expected * 10n ** 18n) / (8_000_000n * 10n ** 18n)).toString());
});

test('ON05 a price that cannot be trusted, or an asset nobody configured, stops the snapshot', () => {
  const stale = reads({ balances: [{ holder: TREASURY, asset: a(0x55), amount: 10n ** 8n }], feeds: { [FEED]: { answer: 65_000_00000000n, updatedAt: 1_899_000_000 } }, pol: null, strategies: [] });
  assert.throws(() => buildNavInput(CONFIG, stale), NavPriceError);
  const fresh = reads({ balances: [{ holder: TREASURY, asset: a(0x55), amount: 10n ** 8n }], pol: null, strategies: [] });
  assert.equal(buildNavInput(CONFIG, fresh).holdings[0].priceScaled, '65000000000', 'one WBTC in USDG atoms');
  assert.throws(() => buildNavInput(CONFIG, reads({ balances: [{ holder: TREASURY, asset: a(0x99), amount: 1n }] })), /not configured/);
  assert.throws(() => buildNavInput(CONFIG, reads({ unitPerWeth: null })), /no WETH price/);
});

test('ON06 the NAV job refuses a configuration that would guess', () => {
  assert.doesNotThrow(() => checkNavConfig(CONFIG));
  assert.throws(() => checkNavConfig({ ...CONFIG, holders: [] }), NavConfigError);
  assert.throws(() => checkNavConfig({ ...CONFIG, algorithmVersion: 'x'.repeat(32) }), /bytes32/);
  assert.throws(() => checkNavConfig({ ...CONFIG, assets: [{ ...CONFIG.assets[0], price: 'spot' }] }), /price must be/);
  assert.throws(() => checkNavConfig({ ...CONFIG, includePol: 'yes' }), /includePol/);
});
