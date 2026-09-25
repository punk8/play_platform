import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ALGORITHM_VERSION, CAVEATS, FullNAVError, computeFullNAV, effectiveAmount, hashFullNAVInput,
  renderFullNAVReport,
} from '../src/adapters/nav-full/index.ts';

const vectors = JSON.parse(readFileSync(new URL('./nav-full-vectors.json', import.meta.url), 'utf8'));
const caseOf = (id) => vectors.cases.find(c => c.id === id);
const inputOf = (id) => structuredClone(caseOf(id).input);

test('NF01 every vector agrees with the independent generator, figure for figure', () => {
  assert.equal(vectors.cases.length, 10, 'ten vectors');
  assert.equal(vectors.algorithmVersion, ALGORITHM_VERSION, 'the same algorithm the module names');
  for (const item of vectors.cases) {
    const got = computeFullNAV(item.input);
    for (const key of ['grossAssets', 'excludedValue', 'haircutValue', 'concentrationCut',
      'externalAssets', 'externalLiabilities', 'netAssets', 'backingPerPot']) {
      assert.equal(got[key], item.expected[key], `${item.id}: ${key}`);
    }
    assert.equal(got.concentration.length, item.expected.concentration.length, `${item.id}: concentration rows`);
    for (let i = 0; i < got.concentration.length; i++) {
      assert.deepEqual(
        { underlying: got.concentration[i].underlying, held: got.concentration[i].held, cap: got.concentration[i].cap, cut: got.concentration[i].cut },
        item.expected.concentration[i], `${item.id}: concentration ${i}`);
    }
    assert.equal(got.excludedLines.length, item.expected.excludedLines.length, `${item.id}: excluded rows`);
  }
});

test('NF02 the identity holds on every vector, and no figure exists only as a difference', () => {
  for (const item of vectors.cases) {
    const r = computeFullNAV(item.input);
    const gross = BigInt(r.grossAssets);
    const taken = BigInt(r.excludedValue) + BigInt(r.haircutValue) + BigInt(r.concentrationCut);
    assert.equal(gross - taken, BigInt(r.externalAssets), `${item.id}: gross - excluded - haircut - concentration`);
    assert.equal(BigInt(r.externalAssets) - BigInt(r.externalLiabilities), BigInt(r.netAssets), `${item.id}: net`);
    // Every term is reported on its own, not inferred from the others.
    for (const key of ['grossAssets', 'excludedValue', 'haircutValue', 'concentrationCut']) {
      assert.match(r[key], /^[0-9]+$/, `${item.id}: ${key} is reported`);
    }
  }
});

test('NF03 a price too young to use is excluded and named, never used and never silent', () => {
  const r = computeFullNAV(inputOf('N03'));
  assert.equal(r.excludedLines.length, 1);
  assert.equal(r.excludedLines[0].reason, 'observation-window');
  assert.match(r.excludedLines[0].detail, /observed for \d+s, \d+s required/);
  assert.notEqual(r.excludedValue, '0', 'and its value is carried in the excluded total');
  // It contributed to gross and to nothing else.
  assert.equal(BigInt(r.grossAssets) - BigInt(r.excludedValue), BigInt(r.externalAssets));
  assert.equal(r.lines.some(l => l.symbol === 'NEW'), false, 'a price nobody can use is not a counted line');
});

test('NF04 an asset that cannot be delivered does not count, and says why', () => {
  const r = computeFullNAV(inputOf('N04'));
  assert.equal(r.excludedLines.length, 1);
  assert.equal(r.excludedLines[0].reason, 'undeliverable');
  assert.equal(r.excludedLines[0].symbol, 'FRZ');
});

test('NF05 the multiplier is applied exactly when the price does not already contain it', () => {
  const r = computeFullNAV(inputOf('N05'));
  const split = r.lines.find(l => l.symbol === 'SPL');
  const included = r.lines.find(l => l.symbol === 'INC');

  assert.equal(split.multiplierApplied, true);
  assert.equal(split.effectiveAmount, (BigInt(split.rawAmount) * BigInt(2)).toString(), 'a 2-for-1 doubles the count');
  assert.equal(included.multiplierApplied, false);
  assert.equal(included.effectiveAmount, included.rawAmount, 'the same split already in the price does not');
  assert.equal(BigInt(split.countedValue), BigInt(included.countedValue) * BigInt(2), 'so one is worth twice the other');

  // Both figures are recorded on both lines, which is what the source asks for.
  assert.equal(split.multiplierScaled, included.multiplierScaled);
  assert.equal(split.rawAmount, included.rawAmount);

  // And the helper on its own.
  const base = { amount: '100', multiplierScaled: (BigInt(3) * BigInt(10) ** BigInt(18)).toString() };
  assert.equal(effectiveAmount({ ...base, priceIncludesMultiplier: false }), BigInt(300));
  assert.equal(effectiveAmount({ ...base, priceIncludesMultiplier: true }), BigInt(100));
  assert.throws(() => effectiveAmount({ amount: '1', multiplierScaled: '0', priceIncludesMultiplier: false }),
    e => e instanceof FullNAVError && e.code === 'INVALID_INPUT');
});

test('NF06 one instrument in two places shares one limit, and splitting it changes nothing', () => {
  const split = computeFullNAV(inputOf('N06'));
  const whole = computeFullNAV(inputOf('N07'));
  assert.equal(split.concentrationCut, whole.concentrationCut, 'two holdings or one, the same cut');
  assert.equal(split.externalAssets, whole.externalAssets);
  assert.equal(split.netAssets, whole.netAssets);
  assert.equal(split.concentration.length, 1);
  assert.equal(split.concentration[0].underlying, 'big');
  assert.equal(BigInt(split.concentration[0].cut), BigInt(split.concentration[0].held) - BigInt(split.concentration[0].cap));
});

test('NF07 the cap is measured before any cut, so one cut never raises the next allowance', () => {
  const r = computeFullNAV(inputOf('N08'));
  assert.equal(r.concentration.length, 2, 'both instruments are over');
  assert.equal(r.concentration[0].cap, r.concentration[1].cap, 'against the same fixed base');
  // If the base fell as it was cut, the second cap would be smaller than the first.
  const base = BigInt(r.grossAssets) - BigInt(r.excludedValue) - BigInt(r.haircutValue);
  assert.equal(BigInt(r.concentration[0].cap), (base * BigInt(3_000)) / BigInt(10_000));
});

test('NF08 cash is not an instrument anyone is concentrated in', () => {
  const r = computeFullNAV(inputOf('N01'));
  assert.equal(r.concentrationCut, '0', 'a book held entirely in one currency is not cut to the cap');
  assert.equal(r.externalAssets, r.grossAssets);
  assert.equal(r.lines[0].concentrationLimited, false);
});

test('NF09 a liability is never haircut', () => {
  const item = caseOf('N09');
  const r = computeFullNAV(item.input);
  const liability = item.input.liabilities[0];
  const full = (BigInt(liability.amount) * BigInt(liability.priceScaled)) / BigInt(10) ** BigInt(liability.decimals);
  assert.equal(r.externalLiabilities, full.toString(), 'the whole obligation, not a discounted one');
  assert.notEqual(r.haircutValue, '0', 'even though the asset behind it was haircut');
});

test('NF10 a haircut deeper than the ceiling is refused, not clamped', () => {
  const input = inputOf('N02');
  input.holdings[0].haircutBps = input.policy.maxHaircutBps + 1;
  assert.throws(() => computeFullNAV(input), e => e instanceof FullNAVError && e.code === 'HAIRCUT_TOO_DEEP');

  const atTheEdge = inputOf('N02');
  atTheEdge.holdings[0].haircutBps = atTheEdge.policy.maxHaircutBps;
  const r = computeFullNAV(atTheEdge);
  assert.equal(BigInt(r.haircutValue) * BigInt(2), BigInt(r.grossAssets), 'exactly at the ceiling is allowed');
});

test('NF11 $POT and $PLAY are still refused outright', () => {
  for (const key of ['pot', 'play']) {
    const input = inputOf('N01');
    input.holdings[0].asset = input.excluded[key];
    assert.throws(() => computeFullNAV(input), e => e instanceof FullNAVError && e.code === 'EXCLUDED_ASSET',
      `a ${key} holding is refused`);
    const withLiability = inputOf('N09');
    withLiability.liabilities[0].asset = withLiability.excluded[key];
    assert.throws(() => computeFullNAV(withLiability), e => e instanceof FullNAVError && e.code === 'EXCLUDED_ASSET',
      `a ${key} liability is refused`);
  }
});

test('NF12 the guards', () => {
  const bad = (mutate, code) => {
    const input = inputOf('N01');
    mutate(input);
    assert.throws(() => computeFullNAV(input), e => e instanceof FullNAVError && e.code === code, code);
  };
  bad(i => { i.chainId = 0; }, 'INVALID_INPUT');
  bad(i => { i.toBlock = i.fromBlock; }, 'INVALID_INPUT');
  bad(i => { i.asOf = 0; }, 'INVALID_INPUT');
  bad(i => { i.completeSupply = '0'; }, 'NO_SUPPLY');
  bad(i => { i.holdings[0].asset = 'not-an-address'; }, 'INVALID_ADDRESS');
  bad(i => { i.holdings[0].underlying = ''; }, 'INVALID_INPUT');
  bad(i => { i.holdings[0].observedSince = 0; }, 'INVALID_INPUT');
  bad(i => { i.holdings[0].decimals = 37; }, 'INVALID_INPUT');
  bad(i => { i.holdings[0].amount = '-1'; }, 'INVALID_INPUT');
  bad(i => { i.policy.minObservationSeconds = 0; }, 'INVALID_POLICY');
  bad(i => { i.policy.perUnderlyingBps = 0; }, 'INVALID_POLICY');
  bad(i => { i.policy.perUnderlyingBps = 10_001; }, 'INVALID_POLICY');
  bad(i => { i.policy.maxHaircutBps = 10_000; }, 'INVALID_POLICY');
  assert.throws(() => computeFullNAV(null), e => e instanceof FullNAVError && e.code === 'INVALID_INPUT');

  // Owing more than is counted is a refusal, not a negative number.
  const insolvent = inputOf('N09');
  insolvent.liabilities[0].amount = (BigInt(10) ** BigInt(24)).toString();
  assert.throws(() => computeFullNAV(insolvent), e => e instanceof FullNAVError && e.code === 'INSOLVENT');
});

test('NF13 the hash commits to the policy, because a NAV under another policy is another NAV', () => {
  const a = inputOf('N10');
  const b = inputOf('N10');
  assert.equal(hashFullNAVInput(a), hashFullNAVInput(b), 'same input, same hash');
  b.policy.perUnderlyingBps = a.policy.perUnderlyingBps + 1;
  assert.notEqual(hashFullNAVInput(a), hashFullNAVInput(b), 'a different cap is a different hash');
  const c = inputOf('N10');
  c.holdings[0].haircutBps = a.holdings[0].haircutBps + 1;
  assert.notEqual(hashFullNAVInput(a), hashFullNAVInput(c), 'and so is a different haircut');
  const d = inputOf('N10');
  d.holdings[0].concentrationLimited = !a.holdings[0].concentrationLimited;
  assert.notEqual(hashFullNAVInput(a), hashFullNAVInput(d), 'and so is a different risk classification');
  assert.match(hashFullNAVInput(a), /^0x[0-9a-f]{64}$/);
});

test('NF14 the report carries every term and every caveat', () => {
  const r = computeFullNAV(inputOf('N10'));
  const text = renderFullNAVReport(r);
  for (const term of [r.grossAssets, r.excludedValue, r.haircutValue, r.concentrationCut,
    r.externalAssets, r.externalLiabilities, r.netAssets, r.backingPerPot, r.inputsHash]) {
    assert.ok(text.includes(term), `the report carries ${term}`);
  }
  assert.match(text, /observation-window/);
  assert.match(text, /undeliverable/);
  assert.match(text, /already in the price/);
  assert.match(text, /concentration big/);
  for (const caveat of CAVEATS) assert.ok(text.includes(caveat), 'every caveat is in the report');
  assert.equal(CAVEATS.length, 4);
});

test('NF15 it does not change the simplified calculator', async () => {
  const simple = await import('../src/adapters/nav-calculator/index.ts');
  assert.equal(typeof simple.computeNAV, 'function');
  assert.notEqual(ALGORITHM_VERSION, 'nav-calculator-v1', 'the full calculation is its own version');
  // The simplified module has no idea this one exists, which is the point: its vectors stay valid.
  const source = readFileSync(new URL('../src/adapters/nav-calculator/index.ts', import.meta.url), 'utf8');
  assert.equal(/nav-full/.test(source.replace(/until K5-3 adds those/, '')), false,
    'the simplified calculator does not import or depend on this one');
});
