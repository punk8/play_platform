import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  DistributionError, buildDistribution, distributionLeaf, verifyDistribution,
} from '../src/adapters/distribution-engine/index.ts';

const DISTRIBUTOR = '0x00000000000000000000000000000000000d1521';
const POT = '0x0000000000000000000000000000000000000907';
const USD = '0x0000000000000000000000000000000000000115';
const ALICE = '0x00000000000000000000000000000000000a11ce';
const BOB = '0x0000000000000000000000000000000000000b0b';
const CAROL = '0x000000000000000000000000000000000000ca01';

const ONE_TRANCHE = [{ delaySeconds: 0, bps: 10_000 }];

function input(overrides = {}) {
  return {
    chainId: 46630,
    distributor: DISTRIBUTOR,
    rootId: 1,
    epochId: 4,
    calculationVersion: 'distribution-engine-v1',
    budgets: [{ asset: POT, amount: '1000' }],
    weights: [
      { houseId: 1, beneficiary: ALICE, weight: '3' },
      { houseId: 2, beneficiary: BOB, weight: '3' },
      { houseId: 3, beneficiary: CAROL, weight: '1' },
    ],
    tranches: ONE_TRANCHE,
    ...overrides,
  };
}

test('DE01 the floors are kept and what they leave behind is the remainder, on its own line', () => {
  // 1000 split 3:3:1 is 428.57…, 428.57…, 142.85… — the floors are 428, 428, 142 and 2 is left over.
  const set = buildDistribution(input());
  assert.deepEqual(set.allocations.map(a => a.amount), ['428', '428', '142']);
  assert.deepEqual(set.lines, [{ asset: POT, declaredTotal: '1000', leafTotal: '998', remainder: '2' }]);
  // The line the contract checks: declared == leafTotal + remainder, to the atom.
  for (const line of set.lines) {
    assert.equal(BigInt(line.declaredTotal), BigInt(line.leafTotal) + BigInt(line.remainder));
  }
  // And the leaf total really is the sum of the leaves, not a number carried alongside them.
  const summed = set.allocations.reduce((total, a) => total + BigInt(a.amount), BigInt(0));
  assert.equal(summed, BigInt(set.lines[0].leafTotal));
});

test('DE02 no allocation depends on another: dropping a beneficiary changes nobody else\'s amount', () => {
  const full = buildDistribution(input());
  const fewer = buildDistribution(input({
    weights: [{ houseId: 1, beneficiary: ALICE, weight: '3' }, { houseId: 2, beneficiary: BOB, weight: '3' }],
  }));
  // Alice and Bob now share a bigger fraction, so their amounts do change — what must not change is that the
  // rule is a pure function of the weights present, with no redistribution of anyone's rounding.
  assert.equal(fewer.allocations[0].amount, '500');
  assert.equal(fewer.lines[0].remainder, '0');
  // With the same weights, the same amounts, whatever order the rows arrive in.
  const reordered = buildDistribution(input({
    weights: [
      { houseId: 3, beneficiary: CAROL, weight: '1' },
      { houseId: 1, beneficiary: ALICE, weight: '3' },
      { houseId: 2, beneficiary: BOB, weight: '3' },
    ],
  }));
  const byBeneficiary = (set) => Object.fromEntries(set.allocations.map(a => [a.beneficiary, a.amount]));
  assert.deepEqual(byBeneficiary(reordered), byBeneficiary(full));
});

test('DE03 a beneficiary\'s tranches add up to its own share, exactly', () => {
  const set = buildDistribution(input({
    tranches: [{ delaySeconds: 0, bps: 5_000 }, { delaySeconds: 30, bps: 2_500 }, { delaySeconds: 60, bps: 2_500 }],
  }));
  const forAlice = set.allocations.filter(a => a.beneficiary === ALICE);
  assert.deepEqual(forAlice.map(a => a.trancheId), [0, 1, 2]);
  // 428 as 50/25/25 is 214 + 107 + 107, and the last tranche carries the odd atom.
  assert.deepEqual(forAlice.map(a => a.amount), ['214', '107', '107']);
  assert.equal(forAlice.reduce((sum, a) => sum + BigInt(a.amount), BigInt(0)), BigInt(428));
  // The period's own totals are unchanged by how a share is sliced.
  assert.deepEqual(set.lines, [{ asset: POT, declaredTotal: '1000', leafTotal: '998', remainder: '2' }]);
  assert.equal(set.leafCount, 9);

  // A split that does not divide: flooring every tranche would lose two atoms of Alice's own share, so the
  // last tranche takes what the others left. (Found by mutation — an even split hides this.)
  const uneven = buildDistribution(input({
    tranches: [{ delaySeconds: 0, bps: 3_333 }, { delaySeconds: 30, bps: 3_333 }, { delaySeconds: 60, bps: 3_334 }],
  }));
  const parts = uneven.allocations.filter(a => a.beneficiary === ALICE);
  assert.deepEqual(parts.map(a => a.amount), ['142', '142', '144']);
  assert.equal(parts.reduce((sum, a) => sum + BigInt(a.amount), BigInt(0)), BigInt(428), 'the share, to the atom');
  assert.deepEqual(uneven.lines, [{ asset: POT, declaredTotal: '1000', leafTotal: '998', remainder: '2' }]);
});

test('DE04 several assets in one root, each with its own line and its own leaves', () => {
  const set = buildDistribution(input({
    budgets: [{ asset: POT, amount: '1000' }, { asset: USD, amount: '70' }],
  }));
  assert.equal(set.lines.length, 2);
  assert.deepEqual(set.lines[1], { asset: USD, declaredTotal: '70', leafTotal: '70', remainder: '0' });
  // An allocationId is one (beneficiary, asset) pair, so the two assets never share a bitmap slot.
  const ids = set.allocations.map(a => a.allocationId);
  assert.equal(new Set(ids).size, 6);
  assert.equal(set.allocations.filter(a => a.asset === USD).length, 3);
});

test('DE05 every proof the engine gives verifies, and nothing else does', () => {
  const set = buildDistribution(input({
    budgets: [{ asset: POT, amount: '1000' }, { asset: USD, amount: '70' }],
    tranches: [{ delaySeconds: 0, bps: 6_000 }, { delaySeconds: 3_600, bps: 4_000 }],
  }));
  for (const allocation of set.allocations) {
    assert.equal(verifyDistribution(allocation.leaf, allocation.proof, set.root), true, 'its own leaf');
    const other = distributionLeaf({
      chainId: 46630, distributor: DISTRIBUTOR, rootId: 1, allocationId: allocation.allocationId,
      beneficiary: allocation.beneficiary, houseId: allocation.houseId, asset: allocation.asset,
      amount: BigInt(allocation.amount) + BigInt(1), trancheId: allocation.trancheId,
    });
    assert.equal(verifyDistribution(other, allocation.proof, set.root), false, 'one atom more is a different leaf');
  }
});

test('DE06 a leaf travels nowhere: the chain, the distributor and the root are all inside it', () => {
  const base = { chainId: 46630, distributor: DISTRIBUTOR, rootId: 1, allocationId: 1, beneficiary: ALICE, houseId: 1, asset: POT, amount: BigInt(428), trancheId: 0 };
  const leaf = distributionLeaf(base);
  assert.notEqual(leaf, distributionLeaf({ ...base, chainId: 1 }));
  assert.notEqual(leaf, distributionLeaf({ ...base, distributor: USD }));
  assert.notEqual(leaf, distributionLeaf({ ...base, rootId: 2 }));
  assert.notEqual(leaf, distributionLeaf({ ...base, asset: USD }));
  // An address has no case on chain, so a checksummed spelling is the same subject.
  assert.equal(leaf, distributionLeaf({ ...base, beneficiary: ALICE.toUpperCase().replace('0X', '0x') }));
});

test('DE07 an input that cannot be distributed is refused by name', () => {
  const cases = [
    [{ budgets: [] }, 'INVALID_INPUT'],
    [{ budgets: [{ asset: POT, amount: '0' }] }, 'INVALID_INPUT'],
    [{ budgets: [{ asset: POT, amount: '1' }, { asset: POT, amount: '1' }] }, 'DUPLICATE_ASSET'],
    [{ weights: [{ houseId: 1, beneficiary: ALICE, weight: '0' }] }, 'NO_WEIGHT'],
    [{ weights: [{ houseId: 0, beneficiary: ALICE, weight: '1' }] }, 'INVALID_WEIGHT'],
    [{ weights: [{ houseId: 1, beneficiary: ALICE, weight: '1' }, { houseId: 2, beneficiary: ALICE, weight: '1' }] }, 'DUPLICATE_BENEFICIARY'],
    [{ tranches: [] }, 'INVALID_TRANCHES'],
    [{ tranches: [{ delaySeconds: 0, bps: 9_999 }] }, 'INVALID_TRANCHES'],
    [{ tranches: [{ delaySeconds: 10, bps: 5_000 }, { delaySeconds: 10, bps: 5_000 }] }, 'INVALID_TRANCHES'],
    [{ distributor: 'not-an-address' }, 'INVALID_ASSET'],
    [{ rootId: 0 }, 'INVALID_INPUT'],
  ];
  for (const [override, code] of cases) {
    assert.throws(() => buildDistribution(input(override)), (error) => {
      assert.ok(error instanceof DistributionError, `${code} threw ${error}`);
      assert.equal(error.code, code);
      return true;
    }, JSON.stringify(override));
  }
});

test('DE08 a beneficiary whose share rounds to nothing takes no leaf at all', () => {
  const set = buildDistribution(input({
    budgets: [{ asset: POT, amount: '10' }],
    weights: [
      { houseId: 1, beneficiary: ALICE, weight: '1000' },
      { houseId: 2, beneficiary: BOB, weight: '1' },
    ],
  }));
  assert.equal(set.allocations.length, 1, 'bob rounds to zero and gets no leaf or bitmap slot');
  assert.equal(set.allocations[0].beneficiary, ALICE);
  assert.equal(set.lines[0].remainder, '1', 'and what he would have had is the remainder');
});

test('DE09 the vector the Solidity test reads is the one this engine produces', () => {
  const set = buildDistribution(input({
    budgets: [{ asset: POT, amount: '1000' }, { asset: USD, amount: '70' }],
    tranches: [{ delaySeconds: 0, bps: 5_000 }, { delaySeconds: 2_592_000, bps: 5_000 }],
  }));
  const path = new URL('./distribution-engine-vectors.json', import.meta.url);
  const vector = {
    note: 'Shared with x402/test/platform/PartnerDistribution.t.sol; regenerate by running this test with WRITE_VECTORS=1.',
    chainId: 46630,
    distributor: DISTRIBUTOR,
    rootId: 1,
    root: set.root,
    leafCount: set.leafCount,
    lineCount: set.lines.length,
    lines: set.lines,
    allocations: set.allocations,
  };
  if (process.env.WRITE_VECTORS === '1') writeFileSync(path, `${JSON.stringify(vector, null, 2)}\n`);
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual({ ...vector, note: stored.note }, stored, 'the vector file is stale; rerun with WRITE_VECTORS=1');
});
