import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { CAVEATS, NAVError, computeNAV, hashNAVInput, renderNAVReport, valueOf } from '../src/adapters/nav-calculator/index.ts';

const POT = '0x0000000000000000000000000000000000000907';
const PLAY = '0x0000000000000000000000000000000000000914';
const WETH = '0x0000000000000000000000000000000000000e74';
const USD = '0x0000000000000000000000000000000000000115';
const E18 = 10n ** 18n;

function input(overrides = {}) {
  return {
    chainId: 46630,
    epochId: 4,
    fromBlock: 900_000,
    toBlock: 999_999,
    algorithmVersion: 'nav-calculator-v1',
    excluded: { pot: POT, play: PLAY },
    completeSupply: (8_000_000n * E18).toString(),
    holdings: [
      { asset: USD, symbol: 'USD', decimals: 6, amount: '2000000000000', priceScaled: E18.toString(), priceSource: 'oracle:usd', priceAt: 1_790_000_000 },
      { asset: WETH, symbol: 'WETH', decimals: 18, amount: (100n * E18).toString(), priceScaled: (3_000n * E18).toString(), priceSource: 'oracle:eth', priceAt: 1_790_000_000 },
    ],
    lpPositions: [],
    liabilities: [],
    ...overrides,
  };
}

test('NC01 A is the external assets less the external liabilities, and b is A over the complete supply', () => {
  const result = computeNAV(input({
    liabilities: [{ label: 'accrued costs', asset: USD, decimals: 6, amount: '500000000000', priceScaled: E18.toString() }],
  }));
  // 2,000,000 USD + 100 WETH at 3,000 = 2,300,000; less 500,000 of costs = 1,800,000.
  assert.equal(result.externalAssets, (2_300_000n * E18).toString());
  assert.equal(result.externalLiabilities, (500_000n * E18).toString());
  assert.equal(result.netAssets, (1_800_000n * E18).toString());
  assert.equal(result.backingPerPot, ((1_800_000n * E18 * E18) / (8_000_000n * E18)).toString());
  assert.equal(result.backingPerPot, '225000000000000000', '0.225 per POT');
});

test('NC02 a holding denominated in $POT or $PLAY is refused, not quietly dropped', () => {
  for (const asset of [POT, PLAY]) {
    assert.throws(() => computeNAV(input({
      holdings: [{ asset, symbol: 'X', decimals: 18, amount: E18.toString(), priceScaled: E18.toString(), priceSource: 's', priceAt: 1 }],
    })), (error) => {
      assert.ok(error instanceof NAVError);
      assert.equal(error.code, 'EXCLUDED_ASSET');
      return true;
    }, `a holding in ${asset} must be an error`);
    // And the same on the liability side: a $POT obligation is not an external liability.
    assert.throws(() => computeNAV(input({
      liabilities: [{ label: 'x', asset, decimals: 18, amount: E18.toString(), priceScaled: E18.toString() }],
    })), (error) => error.code === 'EXCLUDED_ASSET');
  }
});

test('NC03 an LP position contributes its other leg only, and says which one it dropped', () => {
  const result = computeNAV(input({
    holdings: [],
    lpPositions: [{
      venue: 'v3', tokenId: 7, priceSource: 'oracle:pool', priceAt: 1_790_000_000,
      legs: [
        { asset: WETH, symbol: 'WETH', decimals: 18, amount: (10n * E18).toString(), priceScaled: (3_000n * E18).toString() },
        { asset: POT, symbol: 'POT', decimals: 18, amount: (500_000n * E18).toString(), priceScaled: (2n * E18).toString() },
      ],
    }],
  }));
  assert.equal(result.externalAssets, (30_000n * E18).toString(), 'only the WETH leg counts');
  assert.equal(result.droppedLegs.length, 1);
  assert.equal(result.droppedLegs[0].asset, POT);
  assert.match(result.droppedLegs[0].reason, /the token itself/);
  // A pool of two external assets counts both.
  const both = computeNAV(input({
    holdings: [],
    lpPositions: [{
      venue: 'v3', tokenId: 8, priceSource: 'oracle:pool', priceAt: 1,
      legs: [
        { asset: WETH, symbol: 'WETH', decimals: 18, amount: E18.toString(), priceScaled: (3_000n * E18).toString() },
        { asset: USD, symbol: 'USD', decimals: 6, amount: '3000000000', priceScaled: E18.toString() },
      ],
    }],
  }));
  assert.equal(both.externalAssets, (6_000n * E18).toString());
  assert.equal(both.droppedLegs.length, 0);
});

test('NC04 a position whose legs are both excluded is refused', () => {
  assert.throws(() => computeNAV(input({
    holdings: [],
    lpPositions: [{
      venue: 'v3', tokenId: 9, priceSource: 's', priceAt: 1,
      legs: [
        { asset: POT, symbol: 'POT', decimals: 18, amount: E18.toString(), priceScaled: E18.toString() },
        { asset: PLAY, symbol: 'PLAY', decimals: 18, amount: E18.toString(), priceScaled: E18.toString() },
      ],
    }],
  })), (error) => error.code === 'EXCLUDED_POSITION');
});

test('NC05 decimals are honoured, so a six-decimal asset is not valued as an eighteen-decimal one', () => {
  assert.equal(valueOf('1000000', E18.toString(), 6), E18, 'one whole USD is one accounting unit');
  assert.equal(valueOf(E18.toString(), E18.toString(), 18), E18, 'and so is one whole WETH at price 1');
  const result = computeNAV(input({ holdings: [input().holdings[0]] }));
  assert.equal(result.externalAssets, (2_000_000n * E18).toString());
});

test('NC06 an input that cannot be valued is refused by name', () => {
  const cases = [
    [{ completeSupply: '0' }, 'NO_SUPPLY'],
    [{ toBlock: 900_000 }, 'INVALID_INPUT'],
    [{ algorithmVersion: '' }, 'INVALID_INPUT'],
    [{ excluded: { pot: 'nope', play: PLAY } }, 'INVALID_ADDRESS'],
    [{ liabilities: [{ label: 'huge', asset: USD, decimals: 6, amount: '999999999999999', priceScaled: E18.toString() }] }, 'INSOLVENT'],
  ];
  for (const [override, code] of cases) {
    assert.throws(() => computeNAV(input(override)), (error) => {
      assert.ok(error instanceof NAVError, `${code} threw ${error}`);
      assert.equal(error.code, code);
      return true;
    }, JSON.stringify(override));
  }
});

test('NC07 the same input gives the same hash, and any change to a figure changes it', () => {
  const base = input();
  assert.equal(hashNAVInput(base), hashNAVInput(input()), 'pure');
  assert.equal(computeNAV(base).inputsHash, hashNAVInput(base));
  const changes = [
    { completeSupply: (8_000_001n * E18).toString() },
    { epochId: 5 },
    { holdings: [{ ...base.holdings[0], amount: '2000000000001' }, base.holdings[1]] },
    { holdings: [{ ...base.holdings[0], priceSource: 'oracle:other' }, base.holdings[1]] },
    { holdings: [{ ...base.holdings[0], priceAt: 1_790_000_001 }, base.holdings[1]] },
  ];
  for (const change of changes) {
    assert.notEqual(hashNAVInput(input(change)), hashNAVInput(base), JSON.stringify(Object.keys(change)));
  }
});

test('NC08 the report carries the caveats, the dropped legs and the hash', () => {
  const result = computeNAV(input({
    lpPositions: [{
      venue: 'v3', tokenId: 7, priceSource: 'oracle:pool', priceAt: 1,
      legs: [
        { asset: WETH, symbol: 'WETH', decimals: 18, amount: E18.toString(), priceScaled: (3_000n * E18).toString() },
        { asset: POT, symbol: 'POT', decimals: 18, amount: (500_000n * E18).toString(), priceScaled: (2n * E18).toString() },
      ],
    }],
  }));
  const report = renderNAVReport(result);
  assert.match(report, /b = A \/ S_complete/);
  assert.match(report, /Legs dropped, and why/);
  assert.match(report, new RegExp(result.inputsHash));
  for (const caveat of CAVEATS) assert.ok(report.includes(caveat), 'every caveat travels with the number');
  assert.match(report, /no haircut and no concentration limit/);
  assert.match(report, /Prices are an input to this calculation, not an observation/);
});

test('NC09 the vector the Solidity test reads is the one this calculator produces', () => {
  const result = computeNAV(input({
    liabilities: [{ label: 'accrued costs', asset: USD, decimals: 6, amount: '500000000000', priceScaled: E18.toString() }],
    lpPositions: [{
      venue: 'v3', tokenId: 7, priceSource: 'oracle:pool', priceAt: 1_790_000_000,
      legs: [
        { asset: WETH, symbol: 'WETH', decimals: 18, amount: (10n * E18).toString(), priceScaled: (3_000n * E18).toString() },
        { asset: POT, symbol: 'POT', decimals: 18, amount: (500_000n * E18).toString(), priceScaled: (2n * E18).toString() },
      ],
    }],
  }));
  const path = new URL('./nav-calculator-vectors.json', import.meta.url);
  const vector = {
    note: 'Shared with x402/test/platform/NAVRegistry.t.sol; regenerate by running this test with WRITE_VECTORS=1.',
    externalAssets: result.externalAssets,
    externalLiabilities: result.externalLiabilities,
    netAssets: result.netAssets,
    completeSupply: result.completeSupply,
    backingPerPot: result.backingPerPot,
    inputsHash: result.inputsHash,
    droppedLegCount: result.droppedLegs.length,
  };
  if (process.env.WRITE_VECTORS === '1') writeFileSync(path, `${JSON.stringify(vector, null, 2)}\n`);
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual({ ...vector, note: stored.note }, stored, 'the vector file is stale; rerun with WRITE_VECTORS=1');
});
