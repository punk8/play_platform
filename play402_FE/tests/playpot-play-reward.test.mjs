import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { roundCap, allocateRoundRewards, mergeEntries, PlayRewardError } from '../src/adapters/play-reward/index.ts';

const RULES = 'playpot-v1.3-20260909';
const vectors = JSON.parse(await readFile(new URL('./playpot-v13-vectors.json', import.meta.url), 'utf8'));
const byId = id => vectors.cases.find(c => c.id === id);

const T = 10n ** 18n;
const S = 10n ** 6n;
const V = 10n ** 18n;
const GENESIS_BUDGET = String(578880n * T);
const P0 = String((5n * V) / 201n);

const capInput = (genesisRoundId, seasonBudgetAtoms = GENESIS_BUDGET) =>
  ({ seasonBudgetAtoms, genesisRoundId, rulesVersion: RULES });

const allocInput = (entries, roundCapAtoms, overrides = {}) => ({
  entries, roundCapAtoms, rewardBasisPoints: 900, priceScaled: P0, priceScale: String(V),
  stablecoinUnit: String(S), playUnit: String(T), rulesVersion: RULES, ...overrides,
});

const wallets = (count, atoms) =>
  Array.from({ length: count }, (_, i) => ({ walletId: `w${i + 1}`, eligibleAtoms: String(atoms) }));

function expectError(operation, code = 'INVALID_REWARD_INPUT') {
  assert.throws(operation, error => {
    assert.ok(error instanceof PlayRewardError);
    assert.equal(error.name, 'PlayRewardError');
    assert.equal(error.code, code);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected field: ${String(key)}`);
    }
    return true;
  });
}

test('PR01 the halving table matches the rule document tier by tier', () => {
  const expected = byId('H01').expected.tiers;
  assert.equal(expected.length, 6);
  for (const tier of expected) {
    const first = roundCap(capInput(Number(tier.firstRoundId)));
    const last = roundCap(capInput(Number(tier.lastRoundId)));
    assert.equal(first.roundCapAtoms, tier.capAtoms, `tier starting at ${tier.firstRoundId}`);
    assert.equal(last.roundCapAtoms, tier.capAtoms, 'the cap holds across the whole 15-round tier');
    assert.equal(first.halvingIndex, (Number(tier.firstRoundId) - 1) / 15);
  }
  // The boundary the document calls out: round 15 is still the first tier, round 16 halves.
  assert.equal(roundCap(capInput(15)).roundCapAtoms, roundCap(capInput(1)).roundCapAtoms);
  assert.equal(
    BigInt(roundCap(capInput(16)).roundCapAtoms) * 2n,
    BigInt(roundCap(capInput(15)).roundCapAtoms),
  );
});

test('PR02 the 90 round caps fall exactly 30 atoms short of the genesis budget', () => {
  let total = 0n;
  for (let id = 1; id <= 90; id++) total += BigInt(roundCap(capInput(id)).roundCapAtoms);
  assert.equal(BigInt(GENESIS_BUDGET) - total, 30n);
  assert.equal(String(BigInt(GENESIS_BUDGET) - total), byId('H01').expected.budgetShortfallAtoms);
});

test('PR03 every independent reward vector matches field by field', () => {
  const cases = vectors.cases.filter(c => c.kind === 'reward');
  assert.ok(cases.length >= 13, 'Expected the reward vectors to be present');
  for (const c of cases) {
    const cap = roundCap(capInput(Number(c.input.genesisRoundId), c.input.seasonBudgetAtoms));
    assert.equal(cap.roundCapAtoms, c.expected.roundCapAtoms, `${c.id} roundCap`);
    const result = allocateRoundRewards(allocInput(c.input.entries, cap.roundCapAtoms, {
      rewardBasisPoints: Number(c.input.rewardBasisPoints),
      priceScaled: c.input.priceScaled,
      priceScale: c.input.priceScale,
      stablecoinUnit: c.input.stablecoinUnit,
      playUnit: c.input.playUnit,
    }));
    for (const key of ['totalEligibleAtoms', 'rawQuantityAtoms', 'allocatedQuantityAtoms',
                       'committedQuantityAtoms', 'unallocatedRemainderAtoms']) {
      assert.equal(result[key], c.expected[key], `${c.id} ${key}`);
    }
    assert.equal(result.capApplied, c.expected.capApplied, `${c.id} capApplied`);
    assert.equal(result.allocations.length, c.expected.allocations.length, `${c.id} allocation count`);
    for (let i = 0; i < result.allocations.length; i++) {
      assert.equal(result.allocations[i].walletId, c.expected.allocations[i].walletId);
      assert.equal(result.allocations[i].rewardAtoms, c.expected.allocations[i].rewardAtoms, `${c.id} #${i}`);
    }
  }
});

test('PR04 an empty round produces zero without dividing by zero', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  const result = allocateRoundRewards(allocInput([], cap));
  assert.equal(result.totalEligibleAtoms, '0');
  assert.equal(result.rawQuantityAtoms, '0');
  assert.equal(result.allocatedQuantityAtoms, '0');
  assert.equal(result.committedQuantityAtoms, '0');
  assert.equal(result.unallocatedRemainderAtoms, '0');
  assert.equal(result.capApplied, false);
  assert.deepEqual(result.allocations, []);
  const zeroPayers = allocateRoundRewards(allocInput(wallets(3, 0n), cap));
  assert.equal(zeroPayers.allocatedQuantityAtoms, '0');
  for (const a of zeroPayers.allocations) assert.equal(a.rewardAtoms, '0');
});

test('PR05 the round cap wins: committed never exceeds it', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  const over = allocateRoundRewards(allocInput(wallets(3, 3000n * S), cap));
  assert.equal(over.capApplied, true);
  assert.equal(over.allocatedQuantityAtoms, cap);
  assert.ok(BigInt(over.committedQuantityAtoms) <= BigInt(cap));
  assert.ok(BigInt(over.rawQuantityAtoms) > BigInt(cap), 'raw demand exceeded the cap');

  const under = allocateRoundRewards(allocInput(wallets(1, 100n * S), cap));
  assert.equal(under.capApplied, false);
  assert.equal(under.allocatedQuantityAtoms, under.rawQuantityAtoms);
});

test('PR06 the same round total pays the same regardless of wallet spread', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  const spread = allocateRoundRewards(allocInput(wallets(4, 500n * S), cap));
  const single = allocateRoundRewards(allocInput(wallets(1, 2000n * S), cap));
  assert.equal(spread.allocatedQuantityAtoms, single.allocatedQuantityAtoms);
  const gap = BigInt(single.committedQuantityAtoms) - BigInt(spread.committedQuantityAtoms);
  assert.ok(gap >= 0n && gap < 4n, `Only per-wallet rounding dust may differ, saw ${gap}`);
});

test('PR07 a single wallet may take the entire round allowance', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  const result = allocateRoundRewards(allocInput([{ walletId: 'whale', eligibleAtoms: String(10000n * S) }], cap, {
    priceScaled: String(V / 100n),
  }));
  assert.equal(result.committedQuantityAtoms, cap, 'no personal ceiling caps a single wallet');
  assert.equal(result.allocations[0].rewardAtoms, cap);
});

test('PR08 topping up 6 U then 4 U equals a single 10 U payment', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  const merged = mergeEntries([
    { walletId: 'w1', eligibleAtoms: String(6n * S) },
    { walletId: 'w1', eligibleAtoms: String(4n * S) },
  ]);
  assert.deepEqual(merged.entries, [{ walletId: 'w1', eligibleAtoms: String(10n * S) }]);
  const topUp = allocateRoundRewards(allocInput(merged.entries, cap));
  const once = allocateRoundRewards(allocInput([{ walletId: 'w1', eligibleAtoms: String(10n * S) }], cap));
  assert.deepEqual(topUp, once);

  const order = mergeEntries([
    { walletId: 'b', eligibleAtoms: '2' },
    { walletId: 'a', eligibleAtoms: '3' },
    { walletId: 'b', eligibleAtoms: '5' },
  ]);
  assert.deepEqual(order.entries, [{ walletId: 'b', eligibleAtoms: '7' }, { walletId: 'a', eligibleAtoms: '3' }],
    'merged entries keep first-seen order');
  assert.equal(order.mergedCount, 1);
});

test('PR09 the per-wallet rounding remainder stays below the wallet count', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  for (const count of [1, 3, 7, 33]) {
    const result = allocateRoundRewards(allocInput(wallets(count, 7n * S + 1n), cap));
    const remainder = BigInt(result.unallocatedRemainderAtoms);
    assert.equal(remainder, BigInt(result.allocatedQuantityAtoms) - BigInt(result.committedQuantityAtoms));
    assert.ok(remainder >= 0n && remainder < BigInt(count), `remainder ${remainder} for ${count} wallets`);
  }
});

test('PR10 doubling the price halves the quantity while the reference value holds', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  const atP0 = allocateRoundRewards(allocInput(wallets(1, 100n * S), cap));
  const atDouble = allocateRoundRewards(allocInput(wallets(1, 100n * S), cap, { priceScaled: String(BigInt(P0) * 2n) }));
  const doubled = BigInt(atDouble.committedQuantityAtoms) * 2n;
  const single = BigInt(atP0.committedQuantityAtoms);
  // Flooring at twice the price can lose one atom, so the halved quantity is exact to within 1.
  assert.ok(single - doubled >= 0n && single - doubled <= 1n,
    `Doubling the price must halve the quantity, saw ${single} vs ${doubled}`);
});

test('PR11 the output shape is exact, frozen and deterministic', () => {
  const cap = roundCap(capInput(1));
  assert.deepEqual(Object.keys(cap).sort(),
    ['executionKind', 'genesisRoundId', 'halvingIndex', 'roundCapAtoms', 'rulesVersion', 'schemaVersion', 'seasonBudgetAtoms']);
  assert.ok(Object.isFrozen(cap));
  const result = allocateRoundRewards(allocInput(wallets(2, 5n * S), cap.roundCapAtoms));
  assert.deepEqual(Object.keys(result).sort(), [
    'allocatedQuantityAtoms', 'allocations', 'capApplied', 'committedQuantityAtoms', 'executionKind',
    'rawQuantityAtoms', 'rulesVersion', 'schemaVersion', 'totalEligibleAtoms', 'unallocatedRemainderAtoms',
  ]);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.allocations));
  assert.ok(Object.isFrozen(result.allocations[0]));
  assert.throws(() => { result.allocations.push({}); }, TypeError);
  assert.deepEqual(allocateRoundRewards(allocInput(wallets(2, 5n * S), cap.roundCapAtoms)), result);
});

test('PR12 malformed input is rejected without echoing it', () => {
  const cap = roundCap(capInput(1)).roundCapAtoms;
  for (const id of [0, -1, 91, 1.5, NaN, Infinity, '1', null, 2 ** 53]) {
    expectError(() => roundCap(capInput(id)));
  }
  assert.ok(roundCap(capInput(1)) && roundCap(capInput(90)), 'rounds 1 and 90 are inside the genesis season');
  expectError(() => roundCap({ ...capInput(1), rulesVersion: 'other' }), 'UNSUPPORTED_RULES_VERSION');
  expectError(() => roundCap({ seasonBudgetAtoms: GENESIS_BUDGET, rulesVersion: RULES }));

  for (const bad of [0, -1, 10001, 1.5, NaN, '900', null]) {
    expectError(() => allocateRoundRewards(allocInput(wallets(1, S), cap, { rewardBasisPoints: bad })));
  }
  for (const key of ['priceScaled', 'priceScale', 'stablecoinUnit', 'playUnit']) {
    for (const bad of ['0', '-1', '01', '', 1, null]) {
      expectError(() => allocateRoundRewards(allocInput(wallets(1, S), cap, { [key]: bad })));
    }
  }
  expectError(() => allocateRoundRewards(allocInput(wallets(1, S), '-1')));
  expectError(() => allocateRoundRewards(allocInput('nope', cap)));
  expectError(() => allocateRoundRewards(allocInput([{ walletId: 'w1' }], cap)));
  expectError(() => allocateRoundRewards(allocInput([{ walletId: 'w1', eligibleAtoms: '1', extra: 1 }], cap)));
  expectError(() => allocateRoundRewards(allocInput([
    { walletId: 'w1', eligibleAtoms: '1' }, { walletId: 'w1', eligibleAtoms: '2' },
  ], cap)), 'DUPLICATE_WALLET_ENTRY');
  expectError(() => allocateRoundRewards(allocInput(wallets(1001, S), cap)));
  expectError(() => mergeEntries([{ walletId: 'w1', eligibleAtoms: '-1' }]));
});
