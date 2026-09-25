import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDistribution, distributionLeaf, verifyDistribution } from '../src/adapters/distribution-engine/index.ts';
import { buildPartnerInput, checkPartnerConfig, decidePartnerStep, partnerSnapshotHash, PartnerConfigError, publishedAllocations } from '../src/adapters/platform-operator/partner.ts';

// The partner distribution publisher (K3-1): which act comes next, and the engine input it builds.
const a = n => `0x${n.toString(16).padStart(40, '0')}`;
const USDG = a(0x51), WETH = a(0x52), DISTRIBUTOR = a(0xd1);
const base = { currentEpoch: 3, epochEnd: 1_000, now: 2_000, graceSeconds: 60, rootOfEpoch: 0, rootStatus: null, record: null, settled: true };
const record = stage => ({ epochId: 2, rootId: 5, stage, snapshotHash: `0x${'11'.repeat(32)}`, set: { root: `0x${'22'.repeat(32)}`, leafCount: 1, calculationVersion: 'v', lines: [], allocations: [] } });

test('OPP01 one act per step, in order, resuming from the record after a crash', () => {
  assert.equal(decidePartnerStep({ ...base, currentEpoch: 1 }).kind, 'none');
  assert.equal(decidePartnerStep({ ...base, now: 1_030 }).kind, 'wait');
  assert.equal(decidePartnerStep({ ...base, settled: false }).kind, 'settle', 'seat power first');
  assert.equal(decidePartnerStep(base).kind, 'build');
  assert.equal(decidePartnerStep({ ...base, record: record('built') }).kind, 'propose');
  assert.equal(decidePartnerStep({ ...base, rootOfEpoch: 5, rootStatus: 'proposed', record: record('proposed') }).kind, 'fund');
  assert.equal(decidePartnerStep({ ...base, rootOfEpoch: 5, rootStatus: 'funded', record: record('funded') }).kind, 'publish');
  assert.equal(decidePartnerStep({ ...base, rootOfEpoch: 5, rootStatus: 'confirmed', record: record('funded') }).kind, 'publish', 'confirmed before the claims were published: publish them');
  assert.equal(decidePartnerStep({ ...base, rootOfEpoch: 5, rootStatus: 'funded', record: record('published') }).kind, 'none');
  // A root nobody here built is left alone; a record for an older epoch is not mistaken for this one.
  assert.match(decidePartnerStep({ ...base, rootOfEpoch: 9, rootStatus: 'proposed', record: record('proposed') }).reason, /did not build/);
  assert.equal(decidePartnerStep({ ...base, record: { ...record('built'), epochId: 1 } }).kind, 'build');
  // A voided root frees its epoch; a stale record of it is rebuilt, not proposed again.
  assert.equal(decidePartnerStep({ ...base, record: record('funded') }).kind, 'build');
});

test('OPP02 the engine input weights Houses by the power they earned, and every leaf proves against the root', () => {
  const houses = [
    { houseId: 1, owner: a(0xa1), power: 3n * 10n ** 9n },
    { houseId: 2, owner: a(0xa2), power: 0n },
    { houseId: 3, owner: a(0xa3), power: 10n ** 9n },
  ];
  const budgets = [{ asset: USDG, amount: 1_000_000_001n }, { asset: WETH, amount: 10n ** 18n }];
  const input = buildPartnerInput({ chainId: 4663, distributor: DISTRIBUTOR, rootId: 5, epochId: 2, calculationVersion: 'partner-v1', budgets, houses, scheduleDelays: [0, 2_592_000], tranchesBps: [5_000, 5_000] });
  assert.deepEqual(input.weights.map(w => w.houseId), [1, 3], 'a House with no power gets no leaf');
  assert.deepEqual(input.tranches, [{ delaySeconds: 0, bps: 5_000 }, { delaySeconds: 2_592_000, bps: 5_000 }]);
  const set = buildDistribution(input);
  const usdg = set.lines.find(l => l.asset === USDG);
  assert.equal(BigInt(usdg.leafTotal) + BigInt(usdg.remainder), 1_000_000_001n, 'the remainder is on its own line');
  for (const leaf of set.allocations) {
    const hash = distributionLeaf({ chainId: 4663, distributor: DISTRIBUTOR, rootId: 5, allocationId: leaf.allocationId, beneficiary: leaf.beneficiary, houseId: leaf.houseId, asset: leaf.asset, amount: BigInt(leaf.amount), trancheId: leaf.trancheId });
    assert.equal(hash, leaf.leaf);
    assert.ok(verifyDistribution(leaf.leaf, leaf.proof, set.root));
  }
  const rows = publishedAllocations(5, set);
  assert.equal(rows.length, set.allocations.length);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['allocationId', 'amount', 'asset', 'beneficiary', 'houseId', 'proof', 'rootId', 'trancheId']);
  assert.ok(rows.every(r => r.rootId === 5));
  assert.throws(() => buildPartnerInput({ chainId: 4663, distributor: DISTRIBUTOR, rootId: 5, epochId: 2, calculationVersion: 'v', budgets, houses, scheduleDelays: [0], tranchesBps: [5_000, 5_000] }), /schedule has 1 tranches/);
  // The snapshot hash commits to every House and budget; change one and it changes.
  const hash = partnerSnapshotHash(2, houses, budgets);
  assert.equal(hash, partnerSnapshotHash(2, houses, budgets));
  assert.notEqual(hash, partnerSnapshotHash(2, [{ ...houses[0], power: houses[0].power + 1n }, ...houses.slice(1)], budgets));
  assert.notEqual(hash, partnerSnapshotHash(3, houses, budgets));
});

test('OPP03 the job refuses a configuration that would guess', () => {
  const good = { assets: [USDG], scheduleId: 1, tranchesBps: [10_000], calculationVersion: 'partner-v1', rightsVersion: 'rights-v1', graceSeconds: 60, publish: { kind: 'file', path: 'x.json' } };
  assert.doesNotThrow(() => checkPartnerConfig(good));
  assert.throws(() => checkPartnerConfig({ ...good, tranchesBps: [5_000, 4_999] }), /adding up to 10000/);
  assert.throws(() => checkPartnerConfig({ ...good, assets: [] }), PartnerConfigError);
  assert.throws(() => checkPartnerConfig({ ...good, scheduleId: 0 }), /scheduleId/);
  assert.throws(() => checkPartnerConfig({ ...good, rightsVersion: 'r'.repeat(32) }), /bytes32/);
  assert.throws(() => checkPartnerConfig({ ...good, publish: { kind: 'ftp' } }), /publish/);
});

test('OPP04 a reserve whose every share rounds to zero is nothing to distribute, never an empty root', () => {
  // Public testnet 46630, 2026-09-23: epoch 1's root left one atom in the reserve as its remainder, epoch 2 budgeted
  // that atom over two Houses, and the job proposed a root with no leaf, which the contract refuses (InvalidRoot).
  const houses = [{ houseId: 1, owner: a(0xa1), power: 3n }, { houseId: 2, owner: a(0xa2), power: 5n }];
  const budgets = [{ asset: USDG, amount: 1n }];
  const set = buildDistribution(buildPartnerInput({ chainId: 46630, distributor: DISTRIBUTOR, rootId: 2, epochId: 2, calculationVersion: 'partner-v1', budgets, houses, scheduleDelays: [0], tranchesBps: [10_000] }));
  assert.equal(set.leafCount, 0, 'no share reaches one atom');
  assert.equal(BigInt(set.lines[0].remainder), 1n, 'the atom is the remainder, and stays in the reserve');
  const dust = { epochId: 2, rootId: 5, stage: 'empty', snapshotHash: partnerSnapshotHash(2, houses, budgets), set };
  const step = decidePartnerStep({ ...base, record: dust });
  assert.equal(step.kind, 'none');
  assert.match(step.reason, /epoch 2 has nothing to distribute/);
  assert.equal(decidePartnerStep({ ...base, record: { ...dust, stage: 'built' } }).kind, 'none', 'a leafless record an earlier version saved as built is not proposed');
  assert.equal(decidePartnerStep({ ...base, record: { ...dust, epochId: 1 } }).kind, 'build', 'an older epoch\'s record does not settle this one');
  assert.equal(decidePartnerStep({ ...base, record: record('built') }).kind, 'propose', 'a record with leaves is still proposed');
});
