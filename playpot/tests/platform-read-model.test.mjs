import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, indexStep } from '../src/lib/platform/indexer.ts';
import { buildLedger, unlockKey, walletDistributions, withUnlockTimes } from '../src/lib/platform/read-model.ts';
import { monthlyCapOf } from '../src/lib/platform/rpc-source.ts';
import { treasuryView } from '../src/lib/platform/view.ts';
import { ADDRESSES, ALICE, BOB, CONFIG, LEAVES, OPERATOR, T0, EPOCH_LENGTH, baseLogs, memorySource, snapshotValuesAt } from './platform-fixtures.mjs';

async function indexedLedger({ head = 25, leaves = LEAVES, config = CONFIG } = {}) {
  const source = memorySource({ head, logs: baseLogs(), snapshotValues: snapshotValuesAt });
  const store = createMemoryStore();
  for (let i = 0; i < 20; i++) {
    const outcome = await indexStep({ source, store, config });
    if (!outcome.ok || outcome.status === 'idle') break;
  }
  await store.putLeaves(leaves);
  const ledger = buildLedger({
    config,
    cursor: await store.readCursor(),
    events: await store.listEvents(),
    snapshots: await store.listSnapshots(),
    leaves: await store.listLeaves(),
  });
  return { ledger, store };
}

function atoms(value) {
  assert.match(value, /^-?(0|[1-9][0-9]*)$/, `canonical integer: ${value}`);
  return BigInt(value);
}

test('PR01 protocols: Rollpot first, with its agreement, per-epoch and total contributions, PoL confirmed and claimed', async () => {
  const { ledger } = await indexedLedger();
  assert.equal(ledger.configured, true);
  assert.equal(ledger.chainId, 46630);
  assert.deepEqual(ledger.cursor, { blockNumber: 20, blockHash: ledger.cursor.blockHash, blockTimestamp: String(T0 + 20 * 12) });
  assert.equal(ledger.protocols.length, 1);
  const [rollpot] = ledger.protocols;
  assert.equal(rollpot.protocolId, 1);
  assert.equal(rollpot.receiver, '0x000000000000000000000000000000000000ec01');
  assert.equal(rollpot.contributionRateBps, 1500);
  assert.equal(rollpot.configVersion, 1);
  assert.equal(rollpot.termEnd, String(T0 + 365 * 86400));
  assert.equal(rollpot.settlementPolicy, 'on-chain-split');
  assert.deepEqual(rollpot.contributions, [
    { epochId: 1, asset: ADDRESSES.unit, amountAtoms: '24000000', events: 2 },
    { epochId: 2, asset: ADDRESSES.unit, amountAtoms: '30000000', events: 1 },
  ]);
  assert.deepEqual(rollpot.totalContributions, [{ asset: ADDRESSES.unit, amountAtoms: '54000000' }]);
  assert.equal(rollpot.polConfirmedAtoms, (150n * 10n ** 18n).toString());
  assert.equal(rollpot.polClaimedAtoms, (63n * 10n ** 18n).toString());
  assert.equal(rollpot.kind, 'self-operated');
});

test('PR02 epochs: contributions per epoch, windows from the calendar, and the F_available ledger with the configured policy', async () => {
  const { ledger } = await indexedLedger({ config: { ...CONFIG, policy: { retainedBps: 5000, buybackBps: 2000, polBps: 1000, growthBps: 1000, partnerBps: 1000 }, costs: [{ epochId: 1, asset: ADDRESSES.unit, amountAtoms: '4000000', label: 'Approved operating budget' }] } });
  assert.deepEqual(ledger.epochs.map(e => e.epochId), [1, 2]);
  const [first, second] = ledger.epochs;
  assert.equal(first.startsAt, String(T0));
  assert.equal(first.endsAt, String(T0 + EPOCH_LENGTH));
  assert.equal(first.status, 'closed');
  assert.equal(second.status, 'open');
  assert.deepEqual(first.contributions, [{ asset: ADDRESSES.unit, amountAtoms: '24000000', events: 2 }]);
  assert.equal(first.ledger.contributionsAtoms, '24000000');
  assert.equal(first.ledger.costsAtoms, '4000000');
  assert.equal(first.ledger.fAvailableAtoms, '20000000');
  assert.deepEqual(first.ledger.budgets, { retainedAtoms: '10000000', buybackAtoms: '4000000', polAtoms: '2000000', growthAtoms: '2000000', partnerAtoms: '2000000' });
  assert.equal(second.ledger.costsAtoms, '0');
  assert.equal(second.ledger.fAvailableAtoms, '30000000');
  assert.deepEqual(first.roots, [{ rootId: 1, status: 'confirmed' }]);
  assert.deepEqual(second.roots, []);
});

test('PR03 roots carry every on-chain field, their status and the claimed amount', async () => {
  const { ledger } = await indexedLedger();
  assert.equal(ledger.roots.length, 1);
  const [root] = ledger.roots;
  assert.equal(root.rootId, 1);
  assert.equal(root.status, 'confirmed');
  assert.equal(root.bucket, 'App');
  assert.equal(root.epochId, 1);
  assert.equal(root.protocolId, 1);
  assert.equal(root.reservationId, 1);
  assert.equal(root.totalAtoms, (150n * 10n ** 18n).toString());
  assert.equal(root.fundedAtoms, (150n * 10n ** 18n).toString());
  assert.equal(root.claimedAtoms, (63n * 10n ** 18n).toString());
  assert.equal(root.claims, 1);
  assert.equal(root.leafCount, 3);
  assert.equal(root.challengeDeadline, String(T0 + 40 * 86400));
  assert.equal(root.confirmedAt, String(T0 + 40 * 86400));
  assert.equal(root.reservationStatus, 'confirmed');
  assert.equal(root.proposedAtBlock, 12);
});

test('PR04 treasury: recorded flows and snapshot balances side by side, supply, inventory and the monthly ratio', async () => {
  const { ledger } = await indexedLedger();
  const { treasury } = ledger;
  assert.deepEqual(treasury.recordedRevenue, [{ asset: ADDRESSES.unit, symbol: 'U', decimals: 6, amountAtoms: '54000000' }]);
  assert.deepEqual(treasury.withdrawals, [{ asset: ADDRESSES.unit, symbol: 'U', decimals: 6, amountAtoms: '4000000', count: 1 }]);
  assert.deepEqual(treasury.balances, [{ asset: ADDRESSES.unit, symbol: 'U', decimals: 6, amountAtoms: '50000000' }]);
  assert.equal(treasury.snapshotBlock, 20);
  assert.equal(treasury.lockedPrincipalAtoms, '0');
  assert.equal(treasury.unclaimedSaleAtoms, '0');
  assert.equal(treasury.payablesAtoms, (87n * 10n ** 18n).toString());
  assert.deepEqual(treasury.buyback, { burnedAtoms: '0', restockedAtoms: '0', pooledAtoms: '0', deliveredAtoms: '0' });
  assert.deepEqual(treasury.seats, { active: '0', everIssued: '0', unclaimed: '0', reservedOpen: '0', remaining: null, closed: '0', cap: null });
  assert.equal(treasury.principalWithdrawnAtoms, '0');
  assert.deepEqual(treasury.restrictedExternal, []);
  assert.deepEqual(treasury.supply, { completeSupplyAtoms: (10_000_000n * 10n ** 18n).toString(), totalSupplyAtoms: (10_000_000n * 10n ** 18n).toString(), committedNotMintedAtoms: '0', maxSupplyEffectiveAtoms: (12_000_000n * 10n ** 18n).toString() });
  assert.equal(treasury.rewardReserve.balanceAtoms, (2_000_000n * 10n ** 18n - 150n * 10n ** 18n).toString());
  assert.equal(treasury.rewardReserve.releasedAtoms, (150n * 10n ** 18n).toString());
  assert.deepEqual(treasury.monthly, { monthId: 2, capAtoms: (200_000n * 10n ** 18n).toString(), capPending: false, committedAtoms: (150n * 10n ** 18n).toString(), usedBps: '7' });
  assert.deepEqual(treasury.buckets.map(b => b.name), ['App', 'Stake', 'Launch', 'LaunchApp']);
  assert.equal(treasury.buckets[3].budgetAtoms, (200_000n * 10n ** 18n).toString());
  assert.equal(treasury.unlocks.status, 'none-before-stage-2');
  for (const value of [treasury.payablesAtoms, treasury.monthly.capAtoms, treasury.supply.completeSupplyAtoms]) atoms(value);
});

test('PR05 wallet distributions: leaves with on-chain status and the exact claim parameters', async () => {
  const { ledger } = await indexedLedger();
  const alice = walletDistributions(ledger, ALICE.toUpperCase().replace('0X', '0x'));
  assert.equal(alice.address, ALICE);
  assert.deepEqual(alice.leaves.map(l => [l.rootId, l.allocationId, l.status, l.rawAmountAtoms]), [[1, 2, 'claimed', (63n * 10n ** 18n).toString()]]);
  const bob = walletDistributions(ledger, BOB);
  assert.deepEqual(bob.leaves.map(l => [l.status, l.bucket, l.epochId]), [['claimable', 'App', 1]]);
  assert.deepEqual(bob.leaves[0].claim, { rootId: '1', allocationId: '0', houseId: '0', rawAmount: (31500n * 10n ** 15n).toString(), trancheId: '0', proof: ['0x' + '11'.repeat(32)] });
  assert.equal(bob.leaves[0].source, 'POT incentives · from the Playpot platform, every epoch');
  assert.equal(bob.claimableAtoms, (31500n * 10n ** 15n).toString());
  assert.equal(bob.claimedAtoms, '0');
  assert.equal(alice.claimedAtoms, (63n * 10n ** 18n).toString());
  const nobody = walletDistributions(ledger, '0x' + 'ee'.repeat(20));
  assert.deepEqual(nobody.leaves, []);
  assert.throws(() => walletDistributions(ledger, 'not-an-address'));
  // A proposed root is in review, a voided root is void, and the operator sees its own leaf.
  const inReview = buildLedger({ ...ledgerInput(ledger), events: ledger.raw.events.filter(e => e.name !== 'RewardRootConfirmed'), leaves: LEAVES });
  assert.equal(walletDistributions(inReview, OPERATOR).leaves[0].status, 'in-review');
  const voided = buildLedger({ ...ledgerInput(ledger), events: [...ledger.raw.events.filter(e => e.name !== 'RewardRootConfirmed'), { ...ledger.raw.events.find(e => e.name === 'RewardRootProposed'), blockNumber: 13, txHash: '0x' + 'cd'.repeat(32), logIndex: 0, name: 'RewardRootVoided', args: { rootId: '1', by: OPERATOR } }], leaves: LEAVES });
  assert.equal(walletDistributions(voided, OPERATOR).leaves[0].status, 'voided');
  assert.equal(voided.roots[0].status, 'voided');
});

test('PR05b a vesting allocation is a leaf per tranche; each opens at the time the chain gives, and only then counts as claimable', async () => {
  // Bob's 31.5 POT as pol-engine-v2 writes it on a 50/25/25 schedule: three leaves under allocation 0.
  const part = (trancheId, amount) => ({ ...LEAVES[0], trancheId, rawAmountAtoms: amount, proof: ['0x' + String(trancheId + 4).repeat(64)] });
  const leaves = [part(0, (15750n * 10n ** 15n).toString()), part(1, (7875n * 10n ** 15n).toString()), part(2, (7875n * 10n ** 15n).toString()), LEAVES[1], LEAVES[2]];
  const { ledger } = await indexedLedger({ leaves });
  const bob = walletDistributions(ledger, BOB);
  assert.deepEqual(bob.leaves.map(l => [l.allocationId, l.trancheId, l.status, l.unlockAt]), [[0, 0, 'claimable', null], [0, 1, 'locked', null], [0, 2, 'locked', null]], 'three leaves, not one overwritten twice');
  assert.deepEqual(bob.leaves.map(l => l.claim.trancheId), ['0', '1', '2']);
  assert.equal(bob.claimableAtoms, (15750n * 10n ** 15n).toString(), 'without the chain only the first tranche counts');

  // The chain's answer: tranche 0 at confirmation, then 30 and 60 days on. A second before the second opens:
  const confirmedAt = T0 + 40 * 86400;
  const unlocks = new Map([[unlockKey(1, 0), confirmedAt], [unlockKey(1, 1), confirmedAt + 30 * 86400], [unlockKey(1, 2), confirmedAt + 60 * 86400]]);
  const early = withUnlockTimes(bob, unlocks, confirmedAt + 30 * 86400 - 1);
  assert.deepEqual(early.leaves.map(l => [l.status, l.unlockAt]), [['claimable', confirmedAt], ['locked', confirmedAt + 30 * 86400], ['locked', confirmedAt + 60 * 86400]]);
  const later = withUnlockTimes(bob, unlocks, confirmedAt + 30 * 86400);
  assert.deepEqual(later.leaves.map(l => l.status), ['claimable', 'claimable', 'locked'], 'claimable from the second it opens');
  assert.equal(later.claimableAtoms, (23625n * 10n ** 15n).toString());
  // A first tranche whose schedule delays it is locked too; the ledger alone could not have known.
  assert.equal(withUnlockTimes(bob, new Map([[unlockKey(1, 0), confirmedAt + 1]]), confirmedAt).leaves[0].status, 'locked');
  // Claimed, voided and in-review leaves are what the ledger says, whatever the time.
  const alice = walletDistributions(ledger, ALICE);
  assert.deepEqual(withUnlockTimes(alice, new Map([[unlockKey(1, 0), confirmedAt + 999]]), confirmedAt).leaves.map(l => l.status), ['claimed']);
  assert.ok(Object.isFrozen(later.leaves[1]));
});

function ledgerInput(ledger) {
  return { config: CONFIG, cursor: { chainId: 46630, blockNumber: ledger.cursor.blockNumber, blockHash: ledger.cursor.blockHash }, events: ledger.raw.events, snapshots: ledger.raw.snapshots, leaves: ledger.raw.leaves };
}

test('PR06 an empty or unconfigured store yields an honest empty ledger with every section present', async () => {
  const empty = buildLedger({ config: CONFIG, cursor: null, events: [], snapshots: [], leaves: [] });
  assert.equal(empty.configured, true);
  assert.equal(empty.cursor, null);
  assert.deepEqual(empty.protocols, []);
  assert.deepEqual(empty.epochs, []);
  assert.deepEqual(empty.roots, []);
  assert.equal(empty.treasury.snapshotBlock, null);
  assert.deepEqual(empty.treasury.balances, []);
  assert.equal(empty.treasury.monthly, null);
  assert.equal(empty.treasury.supply, null);
  const text = JSON.stringify(empty);
  assert.doesNotMatch(text, /NaN|undefined|\p{Script=Han}/u);
  const unconfigured = buildLedger({ config: null, cursor: null, events: [], snapshots: [], leaves: [] });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.chainId, null);
  const { ledger } = await indexedLedger();
  assert.equal(JSON.stringify(ledger), JSON.stringify((await indexedLedger()).ledger), 'deterministic');
  assert.ok(Object.isFrozen(ledger));
});

test('PR07 a month nobody has used yet shows the cap its first use will take, marked pending, never "no cap"', async () => {
  // Until a reservation, a purchase for partners or a checkpoint snapshots the month, `monthlyCap` reads zero on chain.
  const supply = 10_000_000n * 10n ** 18n;
  assert.deepEqual(monthlyCapOf({ monthId: 13n, checkpointed: false, cap: 0n, completeSupply: supply, capBps: 200n }), { cap: 200_000n * 10n ** 18n, pending: true });
  assert.deepEqual(monthlyCapOf({ monthId: 13n, checkpointed: true, cap: 150_000n * 10n ** 18n, completeSupply: supply, capBps: 200n }), { cap: 150_000n * 10n ** 18n, pending: false }, 'once snapshotted, the chain\'s cap stands');
  assert.deepEqual(monthlyCapOf({ monthId: 0n, checkpointed: false, cap: 0n, completeSupply: supply, capBps: 200n }), { cap: 0n, pending: false }, 'before the calendar there is no month');
  const source = memorySource({ head: 25, logs: baseLogs(), snapshotValues: number => ({ ...snapshotValuesAt(number), monthlyCommitted: '0', monthlyCapPending: true }) });
  const store = createMemoryStore();
  for (let i = 0; i < 20; i++) {
    const outcome = await indexStep({ source, store, config: CONFIG });
    if (!outcome.ok || outcome.status === 'idle') break;
  }
  const ledger = buildLedger({ config: CONFIG, cursor: await store.readCursor(), events: await store.listEvents(), snapshots: await store.listSnapshots(), leaves: [] });
  assert.equal(ledger.treasury.monthly.capPending, true);
  const view = treasuryView(ledger, { play: 'PLAY', pot: 'POT' });
  assert.equal(view.monthly.capPending, true);
  assert.equal(view.monthly.cap, '200,000 POT');
  assert.equal(view.monthly.used, '0.00%', 'a pending cap is a cap: nothing used of it, not "no cap set"');
});
