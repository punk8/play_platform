import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, keccak256, stringToHex } from 'viem';
import {
  DESIGN_VERSION, ENGINE_VERSION, ENGINE_VERSIONS, PolRewardEngineError, buildMerkleTree, canonicalJson, computeEpochRewards,
  leafHash, verifyProof,
} from '../src/adapters/pol-reward-engine/index.ts';
import { buildEpochSnapshot } from '../src/adapters/pol-reward-engine/snapshot.ts';
import { polEpochBudget } from './platform-sim/pol-sensitivity.ts';

const VECTORS_URL = new URL('../../x402/test/fixtures/pol-engine-vectors.json', import.meta.url);
const vectors = JSON.parse(readFileSync(VECTORS_URL, 'utf8'));
const byId = Object.fromEntries(vectors.vectors.map(v => [v.id, v]));
const clone = value => JSON.parse(JSON.stringify(value));
const POT = BigInt('1000000000000000000');
const ALICE = '0x00000000000000000000000000000000000a11ce';
const BOB = '0x0000000000000000000000000000000000000b0b';
const OPERATOR_ADDRESS = '0x00000000000000000000000000000000000d0be1';

function baseInput(overrides = {}) {
  return { ...clone(byId.V1.input), ...overrides };
}

function protocol(overrides = {}) {
  return {
    protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: 7000, operator: '0x00000000000000000000000000000000000d0be1',
    contributions: [{ txHash: `0x${'11'.repeat(32)}`, amountAtoms: '15000000' }],
    history: [],
    participation: [{ roundId: 1, entries: [{ wallet: ALICE, eligibleAtoms: '100' }] }],
    ...overrides,
  };
}

function isFrozenDeep(value) {
  if (value === null || typeof value !== 'object') return true;
  return Object.isFrozen(value) && Object.values(value).every(isFrozenDeep);
}

function expectError(fn, code) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PolRewardEngineError, `expected PolRewardEngineError, got ${caught}`);
  assert.equal(caught.code, code);
  assert.match(caught.message, /^[ -~]+$/);
  return caught;
}

test('RE01 every vector of the independent Python generator is reproduced exactly', () => {
  assert.equal(vectors.engineVersion, ENGINE_VERSION);
  assert.ok(vectors.vectors.length >= 7);
  for (const vector of vectors.vectors) {
    const output = computeEpochRewards(vector.input);
    assert.deepEqual(output, vector.expected, vector.id);
  }
});

test('RE02 the engine is deterministic, returns frozen output and never mutates its input', () => {
  const input = clone(byId.V4.input);
  const before = JSON.stringify(input);
  const first = computeEpochRewards(input);
  const second = computeEpochRewards(input);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(JSON.stringify(input), before);
  assert.ok(isFrozenDeep(first));
});

test('RE03 the snapshot hash is the keccak256 of the canonical JSON: key order does not matter, any value does', () => {
  const input = clone(byId.V1.input);
  const reordered = Object.fromEntries(Object.entries(input).reverse());
  reordered.protocols = reordered.protocols.map(p => Object.fromEntries(Object.entries(p).reverse()));
  assert.equal(computeEpochRewards(reordered).snapshotHash, byId.V1.expected.snapshotHash);
  assert.equal(computeEpochRewards(input).snapshotHash, keccak256(stringToHex(canonicalJson(input))));
  assert.equal(canonicalJson({ b: [1, { z: null, a: 'x' }], a: true }), '{"a":true,"b":[1,{"a":"x","z":null}]}');
  const changed = clone(input);
  changed.protocols[0].participation[0].entries[0].eligibleAtoms = '40000001';
  assert.notEqual(computeEpochRewards(changed).snapshotHash, byId.V1.expected.snapshotHash);
});

test('RE04 missing, zero or stale prices pause the epoch before any division', () => {
  const cases = [
    [{ marketReferencePriceScaled: null }, 'market-price-unavailable'],
    [{ marketReferencePriceScaled: '0' }, 'market-price-unavailable'],
    [{ marketBlock: 1899 }, 'market-price-stale'],
    [{ navScaled: null }, 'nav-unavailable'],
    [{ navScaled: '0' }, 'nav-unavailable'],
    [{ navBlock: 1899 }, 'nav-stale'],
  ];
  for (const [priceOverrides, reason] of cases) {
    const input = baseInput();
    input.price = { ...input.price, ...priceOverrides };
    const output = computeEpochRewards(input);
    assert.equal(output.status, 'paused', reason);
    assert.equal(output.pauseReason, reason);
    assert.equal(output.bindingTerm, 'paused');
    assert.equal(output.eAppAtoms, '0');
    assert.deepEqual(output.roots, []);
    assert.deepEqual(output.proposals, []);
    assert.equal(output.effectivePriceScaled, null);
    assert.equal(output.launchUnusedAtoms, input.budget.launchAppBudgetAtoms);
    assert.equal(output.contributionAtoms, '15000000');
  }
  const boundary = baseInput();
  boundary.price = { ...boundary.price, marketBlock: 1900, navBlock: 1900 }; // age 100 == maxAgeBlocks
  assert.equal(computeEpochRewards(boundary).status, 'computed');
});

test('RE05 E_app = min(B_app, 50% C / p, 25% C / b) with p = max(market, b), ties budget > nav > market, as in the simulator', () => {
  const cases = [
    { market: '10000', nav: '4000', budget: (1000n * POT).toString(), binding: 'market' },
    { market: '4000', nav: '8000', budget: (1000n * POT).toString(), binding: 'nav' },
    { market: '10000', nav: '4000', budget: '1', binding: 'budget' },
    { market: '4000', nav: '8000', budget: '468750000000000000000', binding: 'budget' },
    { market: '8000', nav: '4000', budget: (1000n * POT).toString(), binding: 'nav' }, // p == 2b: both terms equal -> nav
  ];
  for (const c of cases) {
    const input = baseInput();
    input.price = { ...input.price, marketReferencePriceScaled: c.market, navScaled: c.nav };
    input.budget = { ...input.budget, appBudgetAtoms: c.budget };
    const output = computeEpochRewards(input);
    assert.equal(output.bindingTerm, c.binding, JSON.stringify(c));
    const simulated = polEpochBudget({
      designVersion: DESIGN_VERSION,
      contributionAtoms: output.contributionAtoms,
      stablecoinUnit: input.units.stablecoinUnit,
      potUnit: input.units.potUnit,
      priceScale: input.units.priceScale,
      marketReferencePriceScaled: c.market,
      navScaled: c.nav,
      appBudgetAtoms: c.budget,
      marketCapBps: 5000,
      navCapBps: 2500,
      singleDappCapBps: 2500,
      affiliatedCapBps: 2000,
      dailypotAffiliated: true,
      launchBudgetAtoms: input.budget.launchAppBudgetAtoms,
      userShareBps: 7000,
    });
    assert.equal(output.eAppAtoms, simulated.eAppAtoms);
    assert.equal(output.marketTermAtoms, simulated.marketTermAtoms);
    assert.equal(output.navTermAtoms, simulated.navTermAtoms);
    assert.equal(output.effectivePriceScaled, simulated.effectivePriceScaled);
    assert.equal(output.bindingTerm, simulated.bindingTerm);
    assert.equal(output.protocols[0].cappedRewardAtoms, simulated.dappRewardAtoms);
  }
});

test('RE06 W_i = 0.8 C_i + 0.2 mean(previous epochs); with no history the mean is C_i itself', () => {
  const histories = [
    [[], '15000000', '15000000'],
    [[{ epochId: 1, contributionAtoms: '9000000' }], '9000000', '13800000'],
    [[{ epochId: 1, contributionAtoms: '9000000' }, { epochId: 2, contributionAtoms: '10000001' }], '9500000', '13900000'],
    [[{ epochId: 1, contributionAtoms: '1' }, { epochId: 2, contributionAtoms: '2' }, { epochId: 3, contributionAtoms: '4' }], '2', '12000000'],
  ];
  for (const [history, mean, weight] of histories) {
    const input = baseInput({ epochId: 4, protocols: [protocol({ history })] });
    const output = computeEpochRewards(input);
    assert.deepEqual(output.weights, [{ protocolId: 1, contributionAtoms: '15000000', historyMeanAtoms: mean, weightAtoms: weight }]);
  }
  expectError(() => computeEpochRewards(baseInput({ epochId: 2, protocols: [protocol({ history: [{ epochId: 2, contributionAtoms: '1' }] })] })), 'INVALID_ENGINE_INPUT');
  expectError(() => computeEpochRewards(baseInput({ epochId: 5, protocols: [protocol({ history: [{ epochId: 1, contributionAtoms: '1' }, { epochId: 1, contributionAtoms: '2' }] })] })), 'INVALID_ENGINE_INPUT');
  expectError(() => computeEpochRewards(baseInput({ epochId: 5, protocols: [protocol({ history: [1, 2, 3, 4].map(e => ({ epochId: e, contributionAtoms: '1' })) })] })), 'INVALID_ENGINE_INPUT');
});

test('RE07 the single-dApp cap, the affiliated group cap and proportional scaling inside the group', () => {
  const second = protocol({
    protocolId: 2, label: 'second', affiliated: true, operator: '0x0000000000000000000000000000000000000942',
    contributions: [{ txHash: `0x${'33'.repeat(32)}`, amountAtoms: '15000000' }],
    participation: [{ roundId: 3, entries: [{ wallet: '0x000000000000000000000000000000000000da3e', eligibleAtoms: '5' }] }],
  });
  const third = protocol({
    protocolId: 3, label: 'third', affiliated: false, operator: '0x0000000000000000000000000000000000000943',
    contributions: [{ txHash: `0x${'44'.repeat(32)}`, amountAtoms: '15000000' }],
    participation: [],
  });
  // Budget binds at 900 POT; equal weights -> raw 300 each; single cap 225; affiliated pair 450 > 180 -> 90 each.
  const input = baseInput({ epochId: 2, protocols: [third, second, protocol()] });
  input.budget = { ...input.budget, appBudgetAtoms: (900n * POT).toString(), launchAppBudgetAtoms: '0' };
  const output = computeEpochRewards(input);
  assert.equal(output.bindingTerm, 'budget');
  assert.deepEqual(output.protocols.map(p => [p.protocolId, p.rawShareAtoms, p.effectiveCapBps, p.cappedRewardAtoms]), [
    [1, (300n * POT).toString(), 2000, (90n * POT).toString()],
    [2, (300n * POT).toString(), 2000, (90n * POT).toString()],
    [3, (300n * POT).toString(), 2500, (225n * POT).toString()],
  ]);
  assert.equal(output.retainedAtoms, (900n * POT - 405n * POT).toString());
  // Without the group cap binding (only one affiliated dApp) the single dApp gets min(raw, 20%).
  const single = computeEpochRewards(baseInput({ epochId: 2, protocols: [third, protocol()], budget: { ...input.budget } }));
  assert.deepEqual(single.protocols.map(p => p.cappedRewardAtoms), [(180n * POT).toString(), (225n * POT).toString()]);
});

test('RE08 the launch fill is min(retained, B_launch_app) for the named protocol only', () => {
  const input = baseInput();
  input.budget = { ...input.budget, launchAppBudgetAtoms: (5000n * POT).toString() };
  const output = computeEpochRewards(input);
  assert.equal(output.retainedAtoms, (600n * POT).toString());
  assert.equal(output.protocols[0].launchFillAtoms, (600n * POT).toString());
  assert.equal(output.launchUnusedAtoms, (4400n * POT).toString());
  const none = baseInput();
  none.budget = { ...none.budget, launchAppProtocolId: null };
  const untargeted = computeEpochRewards(none);
  assert.equal(untargeted.protocols[0].launchFillAtoms, '0');
  assert.equal(untargeted.launchUnusedAtoms, none.budget.launchAppBudgetAtoms);
  assert.equal(untargeted.roots.length, 1);
  const wrong = baseInput();
  wrong.budget = { ...wrong.budget, launchAppProtocolId: 9 };
  expectError(() => computeEpochRewards(wrong), 'INVALID_ENGINE_INPUT');
});

test('RE09 the u_i split and the per-wallet floor leave every remainder in the reserve', () => {
  const root = byId.V5.expected.roots[0];
  assert.equal(root.splitDustAtoms, '1');
  assert.equal(root.userDustAtoms, '1');
  assert.equal(BigInt(root.userPoolAtoms) + BigInt(root.operatorShareAtoms) + BigInt(root.splitDustAtoms), BigInt(root.amountAtoms));
  assert.equal(root.leaves.reduce((sum, leaf) => sum + BigInt(leaf.rawAmountAtoms), 0n), BigInt(root.totalAtoms));
  assert.equal(BigInt(root.totalAtoms) + BigInt(root.dustAtoms), BigInt(root.amountAtoms));
  assert.ok(!root.leaves.some(leaf => leaf.beneficiary === BOB), 'a zero share has no leaf');
  for (const vector of vectors.vectors) {
    for (const r of vector.expected.roots) {
      assert.equal(r.leaves.reduce((sum, leaf) => sum + BigInt(leaf.rawAmountAtoms), 0n), BigInt(r.totalAtoms));
      assert.ok(r.leaves.every(leaf => BigInt(leaf.rawAmountAtoms) > 0n));
      assert.equal(r.leafCount, r.leaves.length);
    }
  }
  // no eligible weight at all: the whole user pool is dust, the operator leaf remains
  const input = baseInput({ protocols: [protocol({ participation: [] })] });
  const output = computeEpochRewards(input);
  assert.equal(output.roots[0].userDustAtoms, output.roots[0].userPoolAtoms);
  assert.deepEqual(output.roots[0].leaves.map(l => l.role), ['operator']);
  assert.equal(output.roots[0].totalAtoms, output.roots[0].operatorShareAtoms);
});

test('RE10 wallet entries merge across rounds; a wallet twice in one round is rejected', () => {
  const merged = computeEpochRewards(baseInput({ protocols: [protocol({ participation: [
    { roundId: 1, entries: [{ wallet: ALICE, eligibleAtoms: '1' }, { wallet: BOB, eligibleAtoms: '1' }] },
    { roundId: 2, entries: [{ wallet: ALICE, eligibleAtoms: '2' }] },
  ] })] }));
  const single = computeEpochRewards(baseInput({ protocols: [protocol({ participation: [
    { roundId: 1, entries: [{ wallet: ALICE, eligibleAtoms: '3' }, { wallet: BOB, eligibleAtoms: '1' }] },
  ] })] }));
  assert.deepEqual(merged.roots.map(r => r.leaves.map(l => [l.beneficiary, l.rawAmountAtoms])), single.roots.map(r => r.leaves.map(l => [l.beneficiary, l.rawAmountAtoms])));
  expectError(() => computeEpochRewards(baseInput({ protocols: [protocol({ participation: [
    { roundId: 1, entries: [{ wallet: ALICE, eligibleAtoms: '1' }, { wallet: ALICE, eligibleAtoms: '1' }] },
  ] })] })), 'DUPLICATE_WALLET_ENTRY');
});

test('RE11 allocation ids follow the beneficiary address order, the user leaf before the operator leaf of the same address', () => {
  const root = byId.V5.expected.roots[0];
  assert.deepEqual(root.leaves.map(l => [l.allocationId, l.role, l.beneficiary]), [
    [0, 'user', ALICE],
    [1, 'operator', ALICE],
  ]);
  for (const vector of vectors.vectors) {
    const tranches = vector.input.tranchesBps ?? [10000];
    for (const r of vector.expected.roots) {
      // One entry per allocation (a v2 allocation has a leaf per tranche), in beneficiary order.
      const allocations = [...new Map(r.leaves.map(l => [l.allocationId, l])).values()];
      const keys = allocations.map(l => `${l.beneficiary}:${l.role === 'user' ? 0 : 1}`);
      assert.deepEqual(keys, [...keys].sort());
      assert.deepEqual(allocations.map(l => l.allocationId), allocations.map((_, i) => i));
      // Leaves run in (allocation, tranche) order, each pair once.
      const order = r.leaves.map(l => [l.allocationId, l.trancheId]);
      assert.deepEqual(order, [...order].sort((a, b) => a[0] - b[0] || a[1] - b[1]));
      assert.equal(new Set(order.map(pair => pair.join(':'))).size, order.length);
      assert.ok(r.leaves.every(l => l.houseId === 0 && l.trancheId < tranches.length && l.asset === vector.input.asset));
      if (vector.input.engineVersion === 'pol-engine-v1') assert.ok(r.leaves.every(l => l.trancheId === 0), 'v1 is one tranche');
    }
  }
});

test('RE12 root ids run from nextRootId by protocol id, App before LaunchApp, skipping empty roots', () => {
  const v4 = byId.V4.expected;
  assert.deepEqual(v4.roots.map(r => [r.rootId, r.protocolId, r.bucket, r.bucketIndex]), [
    [11, 1, 'App', 0], [12, 1, 'LaunchApp', 3], [13, 2, 'App', 0],
  ]);
  assert.deepEqual(byId.V2.expected.roots.map(r => [r.rootId, r.bucket]), [[9, 'App']]);
  // an amount too small for a single leaf: reported with rootId 0, all dust, no proposal, no root id consumed
  const v8 = byId.V8.expected;
  assert.deepEqual(v8.roots.map(r => [r.rootId, r.leafCount, r.totalAtoms, r.dustAtoms, r.merkleRoot]), [[0, 0, '0', '1', `0x${'0'.repeat(64)}`]]);
  assert.deepEqual(v8.proposals, []);
  const tiny = computeEpochRewards({ ...clone(byId.V8.input), nextRootId: 40 });
  assert.equal(tiny.roots[0].rootId, 0);
  // an empty root ahead of a real one does not consume the id the real one gets
  const pair = baseInput({ epochId: 2, nextRootId: 40, protocols: [
    protocol({ contributions: [{ txHash: `0x${'11'.repeat(32)}`, amountAtoms: '1' }] }),
    protocol({ protocolId: 2, label: 'partner', affiliated: false, userShareBps: 5000, operator: '0x0000000000000000000000000000000000000942',
      contributions: [{ txHash: `0x${'33'.repeat(32)}`, amountAtoms: '9' }],
      participation: [{ roundId: 1, entries: [{ wallet: BOB, eligibleAtoms: '1' }] }] }),
  ] });
  pair.budget = { ...pair.budget, appBudgetAtoms: '10', launchAppBudgetAtoms: '0' };
  const twoRoots = computeEpochRewards(pair);
  assert.deepEqual(twoRoots.roots.map(r => [r.protocolId, r.rootId, r.leafCount, r.amountAtoms]), [[1, 0, 0, '1'], [2, 40, 2, '2']]);
  assert.deepEqual(twoRoots.proposals.map(p => p.rootId), [40]);
  assert.deepEqual(byId.V6.expected.roots, []);
  assert.deepEqual(byId.V6.expected.proposals, []);
  assert.equal(byId.V6.expected.status, 'computed');
});

test('RE13 the Merkle tree: sorted leaves, commutative pairs, odd node promoted, single leaf is the root', () => {
  const a = keccak256(stringToHex('a'));
  const b = keccak256(stringToHex('b'));
  const c = keccak256(stringToHex('c'));
  const one = buildMerkleTree([a]);
  assert.equal(one.root, a);
  assert.deepEqual(one.proofs, [[]]);
  const two = buildMerkleTree([b, a]);
  const pair = (x, y) => keccak256(`0x${(x < y ? x : y).slice(2)}${(x < y ? y : x).slice(2)}`);
  assert.equal(two.root, pair(a, b));
  assert.deepEqual(two.proofs, [[a], [b]]);
  const three = buildMerkleTree([a, b, c]);
  const sorted = [a, b, c].sort();
  assert.equal(three.root, pair(pair(sorted[0], sorted[1]), sorted[2]));
  for (let i = 0; i < 3; i++) assert.ok(verifyProof(three.proofs[i], three.root, [a, b, c][i]));
  assert.ok(!verifyProof(three.proofs[0], three.root, [a, b, c][1]));
  assert.ok(!verifyProof(two.proofs[0], three.root, b));
  assert.ok(!verifyProof([], three.root, a));
  for (const vector of vectors.vectors) {
    for (const r of vector.expected.roots) {
      if (r.leafCount === 0) {
        assert.equal(r.merkleRoot, `0x${'0'.repeat(64)}`);
        continue;
      }
      const built = buildMerkleTree(r.leaves.map(l => l.leafHash));
      assert.equal(built.root, r.merkleRoot);
      r.leaves.forEach((leaf, i) => {
        assert.deepEqual(built.proofs[i], leaf.proof);
        assert.ok(verifyProof(leaf.proof, r.merkleRoot, leaf.leafHash));
      });
    }
  }
  assert.throws(() => buildMerkleTree([]));
});

test('RE14 the leaf hash is the double keccak of the V0.4 p28 abi.encode', () => {
  const leaf = byId.V1.expected.roots[0].leaves[2];
  const fields = {
    chainId: byId.V1.input.chainId, distributor: byId.V1.input.distributor, rootId: 1, allocationId: leaf.allocationId,
    beneficiary: leaf.beneficiary, houseId: 0, asset: byId.V1.input.asset, rawAmountAtoms: leaf.rawAmountAtoms, trancheId: 0,
  };
  assert.equal(leafHash(fields), leaf.leafHash);
  const encoded = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }],
    [BigInt(fields.chainId), fields.distributor, 1n, BigInt(leaf.allocationId), leaf.beneficiary, 0n, fields.asset, BigInt(leaf.rawAmountAtoms), 0n],
  );
  assert.equal(keccak256(keccak256(encoded)), leaf.leafHash);
  assert.notEqual(leafHash({ ...fields, rootId: 2 }), leaf.leafHash);
  assert.notEqual(leafHash({ ...fields, chainId: 1 }), leaf.leafHash);
});

test('RE15 malformed snapshots are rejected with fixed messages that never echo the input', () => {
  const secret = 'SECRET-MARKER-0x9';
  const bad = [
    [{ engineVersion: 'pol-engine-v0' }, 'UNSUPPORTED_ENGINE_VERSION'],
    [{ designVersion: 'other' }, 'UNSUPPORTED_DESIGN_VERSION'],
    [{ extra: secret }, 'INVALID_ENGINE_INPUT'],
    [{ chainId: -1 }, 'INVALID_ENGINE_INPUT'],
    [{ chainId: '46630' }, 'INVALID_ENGINE_INPUT'],
    [{ epochId: 0 }, 'INVALID_ENGINE_INPUT'],
    [{ distributor: '0x00000000000000000000000000000000000A11CE' }, 'INVALID_ENGINE_INPUT'],
    [{ distributor: secret }, 'INVALID_ENGINE_INPUT'],
    [{ asset: '0x0907' }, 'INVALID_ENGINE_INPUT'],
    [{ nextRootId: 0 }, 'INVALID_ENGINE_INPUT'],
    [{ nextRootId: 1.5 }, 'INVALID_ENGINE_INPUT'],
    [{ scheduleId: 0 }, 'INVALID_ENGINE_INPUT'],
    [{ rightsVersion: `${secret}\t` }, 'INVALID_ENGINE_INPUT'],
    [{ rightsVersion: '' }, 'INVALID_ENGINE_INPUT'],
    [{ blockRange: { fromBlock: 2001, toBlock: 2000 } }, 'INVALID_ENGINE_INPUT'],
    [{ units: { potUnit: '0', stablecoinUnit: '1000000', priceScale: '1000000' } }, 'INVALID_ENGINE_INPUT'],
    [{ units: { potUnit: '1e18', stablecoinUnit: '1000000', priceScale: '1000000' } }, 'INVALID_ENGINE_INPUT'],
    [{ price: { ...byId.V1.input.price, marketReferencePriceScaled: '-1' } }, 'INVALID_ENGINE_INPUT'],
    [{ price: { ...byId.V1.input.price, marketBlock: 2001 } }, 'INVALID_ENGINE_INPUT'],
    [{ price: { ...byId.V1.input.price, marketReferencePriceScaled: 10000 } }, 'INVALID_ENGINE_INPUT'],
    [{ budget: { ...byId.V1.input.budget, marketCapBps: 10001 } }, 'INVALID_ENGINE_INPUT'],
    [{ budget: { ...byId.V1.input.budget, appBudgetAtoms: '01' } }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [] }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [protocol(), protocol()] }, 'DUPLICATE_PROTOCOL'],
    [{ protocols: [protocol({ userShareBps: 10001 })] }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [protocol({ label: secret.repeat(5) })] }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [protocol({ label: `${secret}\u00e9` })] }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [protocol({ contributions: [{ txHash: '0x11', amountAtoms: '1' }] })] }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [protocol({ affiliated: 'yes' })] }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [protocol({ participation: [{ roundId: 1, entries: [{ wallet: secret, eligibleAtoms: '1' }] }] })] }, 'INVALID_ENGINE_INPUT'],
    [{ protocols: [protocol({ participation: [{ roundId: 1, entries: [{ wallet: ALICE, eligibleAtoms: 1 }] }] })] }, 'INVALID_ENGINE_INPUT'],
  ];
  for (const [overrides, code] of bad) {
    const error = expectError(() => computeEpochRewards(baseInput(overrides)), code);
    assert.ok(!error.message.includes(secret));
  }
  for (const value of [null, 'text', [], 42, Object.create({ engineVersion: ENGINE_VERSION })]) {
    expectError(() => computeEpochRewards(value), 'INVALID_ENGINE_INPUT');
  }
  const missing = baseInput();
  delete missing.units;
  expectError(() => computeEpochRewards(missing), 'INVALID_ENGINE_INPUT');
});

test('RE16 proposals carry exactly the on-chain RootInput fields and the derived hashes', () => {
  const output = computeEpochRewards(byId.V1.input);
  assert.equal(output.proposals.length, 2);
  for (const [index, proposal] of output.proposals.entries()) {
    const root = output.roots[index];
    assert.deepEqual(Object.keys(proposal).sort(), [
      'bucket', 'calculationVersion', 'eligibilityVersion', 'epochId', 'expectedLedgerVersion', 'leafCount', 'merkleRoot',
      'protocolId', 'rightsVersion', 'rootId', 'scheduleId', 'snapshotHash', 'total',
    ].sort());
    assert.equal(proposal.rootId, root.rootId);
    assert.equal(proposal.bucket, root.bucketIndex);
    assert.equal(proposal.total, root.totalAtoms);
    assert.equal(proposal.leafCount, root.leafCount);
    assert.equal(proposal.merkleRoot, root.merkleRoot);
    assert.equal(proposal.epochId, byId.V1.input.epochId);
    assert.equal(proposal.scheduleId, byId.V1.input.scheduleId);
    assert.equal(proposal.expectedLedgerVersion, byId.V1.input.ledgerVersion);
    assert.equal(proposal.snapshotHash, output.snapshotHash);
    assert.equal(root.assetTotalsHash, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [byId.V1.input.asset, BigInt(root.totalAtoms)])));
  }
  assert.equal(output.calculationVersion, keccak256(stringToHex('pol-engine-v1')));
  assert.equal(output.rightsVersion, keccak256(stringToHex(byId.V1.input.rightsVersion)));
  assert.equal(output.eligibilityVersion, keccak256(stringToHex(byId.V1.input.eligibilityVersion)));
});

test('RE17 the replay CLI prints the same bytes twice, exposes the full object with --json and fails closed', () => {
  const cli = fileURLToPath(new URL('../verification/run-pol-engine.ts', import.meta.url));
  const example = fileURLToPath(new URL('../verification/pol-engine.example.json', import.meta.url));
  const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
  const run = args => spawnSync(tsx, [cli, ...args], { encoding: 'utf8' });
  const first = run([example]);
  const second = run([example]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.match(first.stdout, /^# Proof of Liquidity epoch /);
  assert.match(first.stdout, /pol-engine-v2/);
  assert.doesNotMatch(first.stdout, /\p{Script=Han}/u);
  const json = run([example, '--json']);
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(parsed, computeEpochRewards(JSON.parse(readFileSync(example, 'utf8'))));
  assert.equal(parsed.status, 'computed');
  assert.ok(parsed.roots.length >= 1);
  const usage = run([]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^Usage: run-pol-engine.ts <snapshot.json> \[--json\]/);
  const broken = run([fileURLToPath(new URL('./pol-reward-engine.test.mjs', import.meta.url))]);
  assert.equal(broken.status, 1);
  assert.equal(broken.stderr, 'The epoch could not be computed from this snapshot file.\n');
  assert.equal(broken.stdout, '');
});

test('RE18 the example snapshot is labelled illustrative and the output holds only integers and ASCII', () => {
  const example = JSON.parse(readFileSync(fileURLToPath(new URL('../verification/pol-engine.example.json', import.meta.url)), 'utf8'));
  assert.equal(example.engineVersion, ENGINE_VERSION);
  assert.match(example.rightsVersion, /^[ -~]+$/);
  const output = computeEpochRewards(example);
  assert.doesNotMatch(JSON.stringify(output), /\p{Script=Han}/u);
  let amounts = 0;
  (function walk(value, key) {
    if (Array.isArray(value)) value.forEach(item => walk(item, key));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => walk(v, k));
    else if (typeof value === 'string' && (key.endsWith('Atoms') || key === 'total' || key === 'effectivePriceScaled')) {
      amounts++;
      assert.match(value, /^(0|[1-9][0-9]*)$/, `${key} is a canonical integer string`);
    }
  })(output, '');
  assert.ok(amounts > 20);
});

test('RE19 amounts far beyond the double range keep every digit', () => {
  const huge = `1${'0'.repeat(36)}`;
  const input = baseInput({ protocols: [protocol({
    contributions: [{ txHash: `0x${'11'.repeat(32)}`, amountAtoms: huge }],
    participation: [{ roundId: 1, entries: [
      { wallet: ALICE, eligibleAtoms: huge },
      { wallet: BOB, eligibleAtoms: '1' },
    ] }],
  })] });
  input.budget = { ...input.budget, appBudgetAtoms: `9${'0'.repeat(50)}`, launchAppBudgetAtoms: '0' };
  const output = computeEpochRewards(input);
  const eApp = BigInt(output.eAppAtoms);
  assert.equal(eApp, (BigInt(huge) * 5000n * 1000000n * POT) / (10000n * 1000000n * 10000n));
  const reward = (eApp * 2000n) / 10000n;
  const userPool = (reward * 7000n) / 10000n;
  const alice = output.roots[0].leaves.find(l => l.role === 'user' && l.beneficiary === ALICE);
  assert.equal(BigInt(alice.rawAmountAtoms), (userPool * BigInt(huge)) / (BigInt(huge) + 1n));
});

test('RE20 the price age boundary and the block range are validated, not silently accepted', () => {
  const input = baseInput();
  input.price = { ...input.price, maxAgeBlocks: 0, marketBlock: 2000, navBlock: 2000 };
  assert.equal(computeEpochRewards(input).status, 'computed');
  input.price = { ...input.price, marketBlock: 1999 };
  assert.equal(computeEpochRewards(input).pauseReason, 'market-price-stale');
  const ahead = baseInput();
  ahead.price = { ...ahead.price, navBlock: 2001 };
  expectError(() => computeEpochRewards(ahead), 'INVALID_ENGINE_INPUT');
  const range = baseInput({ blockRange: { fromBlock: 0, toBlock: 0 } });
  range.price = { ...range.price, marketBlock: 0, navBlock: 0 };
  assert.equal(computeEpochRewards(range).status, 'computed');
});

test('RE21 the snapshot builder filters by epoch, merges a wallet within a round, keeps three epochs of history and lowercases addresses', () => {
  // V10 is V1 as a single-tranche v2 snapshot, which is what the builder writes for a one-tranche schedule.
  const frame = { ...clone(byId.V10.input) };
  delete frame.protocols;
  delete frame.engineVersion;
  delete frame.designVersion;
  const built = buildEpochSnapshot({ ...frame, distributor: frame.distributor.toUpperCase().replace('0X', '0x') }, [{
    protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: 7000, operator: '0x00000000000000000000000000000000000D0BE1',
    contributions: [
      { txHash: `0x${'22'.repeat(32)}`, amountAtoms: '6000000', epochId: 1, protocolId: 1 },
      { txHash: `0x${'11'.repeat(32)}`, amountAtoms: '9000000', epochId: 1, protocolId: 1 },
      { txHash: `0x${'99'.repeat(32)}`, amountAtoms: '5', epochId: 2, protocolId: 1 },
      { txHash: `0x${'98'.repeat(32)}`, amountAtoms: '7', epochId: 1, protocolId: 2 },
    ],
    history: [{ epochId: 5, contributionAtoms: '1' }],
    tickets: [
      { roundId: 2, buyer: '0x000000000000000000000000000000000000CA01', amountAtoms: '10000000' },
      { roundId: 1, buyer: ALICE, amountAtoms: '15000000' },
      { roundId: 1, buyer: BOB, amountAtoms: '30000000' },
      { roundId: 1, buyer: ALICE.toUpperCase().replace('0X', '0x'), amountAtoms: '25000000' },
      { roundId: 2, buyer: ALICE, amountAtoms: '20000000' },
    ],
  }]);
  // The vector lists round-1 entries as they were typed; the builder orders entries by wallet, so the snapshot hash
  // differs while every computed number is identical.
  assert.equal(built.engineVersion, ENGINE_VERSION);
  assert.deepEqual(built.tranchesBps, [10000], 'the split is the frame\'s, never a default');
  const out = computeEpochRewards(built);
  const strip = value => JSON.parse(JSON.stringify(value).split(out.snapshotHash).join('SNAPSHOT').split(byId.V10.expected.snapshotHash).join('SNAPSHOT'));
  assert.deepEqual(strip(out), strip(byId.V10.expected));
  assert.deepEqual(built.protocols[0].participation, [
    { roundId: 1, entries: [{ wallet: BOB, eligibleAtoms: '30000000' }, { wallet: ALICE, eligibleAtoms: '40000000' }] },
    { roundId: 2, entries: [{ wallet: '0x000000000000000000000000000000000000ca01', eligibleAtoms: '10000000' }, { wallet: ALICE, eligibleAtoms: '20000000' }] },
  ]);
  assert.deepEqual(built.protocols[0].contributions, byId.V1.input.protocols[0].contributions);
  assert.deepEqual(computeEpochRewards(built), computeEpochRewards(JSON.parse(JSON.stringify(built))), 'stable across a JSON round trip');
  assert.ok(Object.isFrozen(built.protocols[0]));
  const later = buildEpochSnapshot({ ...frame, epochId: 6 }, [{
    protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: 7000, operator: OPERATOR_ADDRESS,
    contributions: [], history: [1, 2, 3, 4, 5].map(epochId => ({ epochId, contributionAtoms: String(epochId) })), tickets: [],
  }]);
  assert.deepEqual(later.protocols[0].history.map(h => h.epochId), [3, 4, 5], 'only the three previous epochs');
});

test('RE22 v2 splits every allocation into tranches: floor per tranche, the last takes the rounding, a zero part is not written', () => {
  const v9 = byId.V9.expected;
  const bps = byId.V9.input.tranchesBps;
  assert.deepEqual(bps, [5000, 2500, 2500], 'V0.4 p21');
  assert.equal(v9.engineVersion, 'pol-engine-v2');
  assert.equal(v9.calculationVersion, keccak256(stringToHex('pol-engine-v2')));
  // The same snapshot as v1 (no split) assigns every allocation the same amount: the split changes when, not who or how much.
  const asV1 = clone(byId.V9.input);
  asV1.engineVersion = 'pol-engine-v1';
  delete asV1.tranchesBps;
  const unsplit = computeEpochRewards(asV1);
  let skipped = 0;
  let rounded = 0;
  for (const [r, root] of v9.roots.entries()) {
    assert.equal(root.totalAtoms, unsplit.roots[r].totalAtoms, 'the root total is the unsplit total');
    assert.equal(root.dustAtoms, unsplit.roots[r].dustAtoms);
    for (const allocation of unsplit.roots[r].leaves) {
      const parts = root.leaves.filter(l => l.allocationId === allocation.allocationId);
      assert.ok(parts.every(l => l.beneficiary === allocation.beneficiary && l.role === allocation.role));
      const amount = BigInt(allocation.rawAmountAtoms);
      assert.equal(parts.reduce((sum, l) => sum + BigInt(l.rawAmountAtoms), 0n), amount, 'the parts add up to the allocation exactly');
      let placed = 0n;
      let exact = 0n;
      bps.forEach((share, trancheId) => {
        const expected = trancheId === bps.length - 1 ? amount - placed : (amount * BigInt(share)) / 10000n;
        placed += expected;
        const leaf = parts.find(l => l.trancheId === trancheId);
        if (expected === 0n) { assert.equal(leaf, undefined, 'a zero part is not written'); skipped++; } else assert.equal(leaf.rawAmountAtoms, expected.toString());
        if (trancheId === bps.length - 1 && expected * 10000n !== amount * BigInt(share)) rounded++;
        // Rounding only ever pays later: what has unlocked by any tranche is never more than its exact share.
        exact += BigInt(share);
        assert.ok(placed * 10000n <= amount * exact, 'no tranche pays ahead of its share');
      });
    }
  }
  assert.ok(skipped >= 1 && rounded >= 1, 'V9 exercises both the skipped zero and the rounding');
  // Every proof verifies against its root, across tranches of the same allocation id.
  for (const root of v9.roots) for (const leaf of root.leaves) assert.ok(verifyProof(leaf.proof, root.merkleRoot, leaf.leafHash));
  assert.equal(v9.proposals[0].leafCount, v9.roots[0].leaves.length, 'the leaf count is the tranche leaves');
});

test('RE23 each version has exactly its own fields: v1 has no split, v2 always states one, and a bad split is refused', () => {
  const v1 = clone(byId.V1.input);
  expectError(() => computeEpochRewards({ ...v1, tranchesBps: [10000] }), 'INVALID_ENGINE_INPUT');
  const v2 = clone(byId.V9.input);
  const missing = clone(v2);
  delete missing.tranchesBps;
  expectError(() => computeEpochRewards(missing), 'INVALID_ENGINE_INPUT');
  expectError(() => computeEpochRewards({ ...v2, engineVersion: 'pol-engine-v3' }), 'UNSUPPORTED_ENGINE_VERSION');
  const sixteen = Array.from({ length: 16 }, (_, i) => (i < 15 ? 625 : 10000 - 15 * 625));
  assert.equal(computeEpochRewards({ ...v2, tranchesBps: sixteen }).status, 'computed', 'sixteen tranches are allowed');
  // Short of 10000 is refused too: the last tranche would quietly take whatever the others left (50/50 for 50/25).
  for (const bad of [[], [10001], [5000, 5001], [5000, 2500], [9999], [0, 10000], [5000, '5000'], [5000.5, 4999.5], [-1, 10001], Array.from({ length: 17 }, (_, i) => (i < 16 ? 588 : 10000 - 16 * 588)), '10000', null]) {
    expectError(() => computeEpochRewards({ ...v2, tranchesBps: bad }), 'INVALID_ENGINE_INPUT');
  }
  assert.deepEqual([...ENGINE_VERSIONS], ['pol-engine-v1', 'pol-engine-v2']);
  // A v1 snapshot still computes exactly as it did, so a root proposed under v1 can always be recomputed.
  assert.deepEqual(computeEpochRewards(byId.V1.input), byId.V1.expected);
});
