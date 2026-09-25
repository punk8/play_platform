import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, decodePlatformLog, indexStep } from '../src/lib/platform/indexer.ts';
import { ADDRESSES, ALICE, CONFIG, RECEIVER, baseLogs, blockHash, encodeLog, memorySource, snapshotValuesAt, txHashOf } from './platform-fixtures.mjs';

function fixture(overrides = {}) {
  const source = memorySource({ head: 20, logs: baseLogs(), snapshotValues: snapshotValuesAt, ...overrides });
  const store = createMemoryStore();
  return { source, store };
}

async function runUntilIdle(source, store, config = CONFIG, limit = 20) {
  const outcomes = [];
  for (let i = 0; i < limit; i++) {
    const outcome = await indexStep({ source, store, config });
    outcomes.push(outcome);
    if (!outcome.ok || outcome.status === 'idle') break;
  }
  return outcomes;
}

test('PI01 a raw log from a known contract decodes into a normalized event row', () => {
  const raw = encodeLog({ address: ADDRESSES.collector, event: 'RevenueContributed', args: { protocolId: 1n, asset: ADDRESSES.unit, amount: 15_000_000n, epochId: 1n }, blockNumber: 4, blockHashValue: blockHash('main', 4), txHash: txHashOf('a'), logIndex: 3 });
  const event = decodePlatformLog(raw, CONFIG.chainId, CONFIG.addresses);
  assert.deepEqual(event, {
    chainId: CONFIG.chainId, blockNumber: 4, blockHash: blockHash('main', 4), txHash: txHashOf('a'), logIndex: 3,
    address: ADDRESSES.collector, contract: 'collector', name: 'RevenueContributed',
    args: { protocolId: '1', asset: ADDRESSES.unit, amount: '15000000', epochId: '1' },
  });
  const upper = decodePlatformLog({ ...raw, address: raw.address.toUpperCase().replace('0X', '0x') }, CONFIG.chainId, CONFIG.addresses);
  assert.equal(upper?.address, ADDRESSES.collector, 'addresses are lowercased');
  assert.equal(decodePlatformLog({ ...raw, address: ADDRESSES.unit }, CONFIG.chainId, CONFIG.addresses), null, 'unknown addresses are ignored');
  assert.equal(decodePlatformLog({ ...raw, address: ADDRESSES.registry }, CONFIG.chainId, CONFIG.addresses), null, 'a known contract emitting another contract\'s event is ignored');
  assert.equal(decodePlatformLog({ ...raw, topics: ['0x' + 'ab'.repeat(32), ...raw.topics.slice(1)] }, CONFIG.chainId, CONFIG.addresses), null, 'unknown events are ignored');
  assert.equal(decodePlatformLog({ ...raw, data: '0x12' }, CONFIG.chainId, CONFIG.addresses), null, 'undecodable data is ignored');
});

test('PI02 the first step starts at the configured block, respects confirmations and the block budget, and records cursor, checkpoint and snapshot', async () => {
  const { source, store } = fixture();
  const first = await indexStep({ source, store, config: CONFIG });
  assert.deepEqual(first, { ok: true, status: 'advanced', from: 1, to: 5, head: 20, safeHead: 15, logs: 3, stored: 3, skipped: 0, rolledBackTo: null });
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(await store.readCursor(), { chainId: CONFIG.chainId, blockNumber: 5, blockHash: blockHash('main', 5) });
  const events = await store.listEvents();
  assert.deepEqual(events.map(e => [e.blockNumber, e.name]), [[2, 'ProtocolRegistered'], [2, 'ProtocolConfigured'], [4, 'RevenueContributed']]);
  assert.equal(events.length, 3);
  assert.deepEqual((await store.listCheckpoints()).map(c => c.blockNumber), [5]);
  const [snapshot] = await store.listSnapshots();
  assert.equal(snapshot.blockNumber, 5);
  assert.equal(snapshot.values.vaultBalances[0].amount, '15000000');
  assert.equal(snapshot.values.blockTimestamp, String(1_800_000_000 + 60));
});

test('PI03 nothing beyond head minus confirmations is indexed, and a caught-up store reports idle', async () => {
  const { source, store } = fixture();
  const outcomes = await runUntilIdle(source, store);
  assert.deepEqual(outcomes.map(o => [o.status, o.from, o.to]), [['advanced', 1, 5], ['advanced', 6, 10], ['advanced', 11, 15], ['idle', undefined, undefined]]);
  const events = await store.listEvents();
  assert.ok(events.every(e => e.blockNumber <= 15));
  assert.ok(!events.some(e => e.name === 'RewardClaimed'), 'block 16 waits for confirmations');
  assert.equal(events.filter(e => e.name === 'RevenueContributed').length, 2, 'the impostor emitter at the U address is ignored');
  source.setHead(25);
  const more = await runUntilIdle(source, store);
  assert.deepEqual(more.map(o => [o.status, o.from, o.to]), [['advanced', 16, 20], ['idle', undefined, undefined]]);
  assert.ok((await store.listEvents()).some(e => e.name === 'RewardClaimed' && e.args.beneficiary === ALICE));
});

test('PI04 events are idempotent on (chainId, txHash, logIndex): re-appending changes nothing', async () => {
  const { source, store } = fixture();
  await runUntilIdle(source, store);
  const before = await store.listEvents();
  await store.appendEvents(before);
  await store.appendEvents([{ ...before[0], args: { ...before[0].args, tampered: 'x' } }]);
  const after = await store.listEvents();
  assert.equal(after.length, before.length);
  assert.deepEqual(after[0], before[0], 'the first write wins');
  // A cursor rewound by hand re-reads the same range without duplicating rows.
  await store.writeCursor({ chainId: CONFIG.chainId, blockNumber: 10, blockHash: blockHash('main', 10) });
  const again = await indexStep({ source, store, config: CONFIG });
  assert.equal(again.status, 'advanced');
  assert.equal(again.stored, 0, 'already present');
  assert.equal((await store.listEvents()).length, before.length);
});

test('PI05 the block budget bounds every step and the cursor never skips a block', async () => {
  const { source, store } = fixture();
  const outcomes = await runUntilIdle(source, store, { ...CONFIG, maxBlocks: 2 });
  const ranges = outcomes.filter(o => o.status === 'advanced').map(o => [o.from, o.to]);
  assert.deepEqual(ranges, [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 15]]);
  assert.ok(ranges.every(([from, to]) => to - from + 1 <= 2));
});

test('PI06 a reorg below the cursor rolls back to the last checkpoint that still matches the chain, then re-indexes the fork', async () => {
  const { source, store } = fixture();
  await runUntilIdle(source, store);
  assert.equal((await store.readCursor()).blockNumber, 15);
  // Blocks 12 and up are replaced: the proposal never happened on the new branch, a different contribution did.
  source.fork({ at: 12, label: 'b', logs: [{ fork: 'b', blockNumber: 13, address: ADDRESSES.collector, event: 'RevenueContributed', args: { protocolId: 1n, asset: ADDRESSES.unit, amount: 5_000_000n, epochId: 1n } }] });
  const rollback = await indexStep({ source, store, config: CONFIG });
  assert.equal(rollback.status, 'rolled-back');
  assert.equal(rollback.rolledBackTo, 10);
  const cursor = await store.readCursor();
  assert.deepEqual(cursor, { chainId: CONFIG.chainId, blockNumber: 10, blockHash: blockHash('main', 10) });
  assert.ok(!(await store.listEvents()).some(e => e.blockNumber > 10), 'events above the checkpoint are gone');
  assert.ok(!(await store.listSnapshots()).some(s => s.blockNumber > 10));
  assert.deepEqual((await store.listCheckpoints()).map(c => c.blockNumber), [5, 10]);
  const redo = await runUntilIdle(source, store);
  assert.deepEqual(redo.map(o => o.status), ['advanced', 'idle']);
  const events = await store.listEvents();
  assert.ok(!events.some(e => e.name === 'RewardRootProposed'), 'the orphaned proposal is not in the ledger');
  const forked = events.find(e => e.blockNumber === 13);
  assert.equal(forked.args.amount, '5000000');
  assert.equal(forked.blockHash, blockHash('fork-b', 13));
});

test('PI07 a fork deeper than every checkpoint rolls back to the start block', async () => {
  const { source, store } = fixture();
  await runUntilIdle(source, store);
  source.fork({ at: 3, label: 'c', logs: [] });
  const rollback = await indexStep({ source, store, config: CONFIG });
  assert.equal(rollback.status, 'rolled-back');
  assert.equal(rollback.rolledBackTo, 0);
  assert.equal(await store.readCursor(), null);
  assert.deepEqual(await store.listEvents(), []);
  const redo = await runUntilIdle(source, store);
  assert.equal(redo[0].from, 1);
});

test('PI08 port failures are reported, never thrown, and leave the store untouched', async () => {
  const { store } = fixture();
  const broken = { async head() { throw new Error('rpc down'); }, async blockHash() { return null; }, async logs() { return []; }, async snapshot() { return {}; } };
  const outcome = await indexStep({ source: broken, store, config: CONFIG });
  assert.deepEqual(outcome, { ok: false, status: 'source-failed' });
  assert.equal(await store.readCursor(), null);
  const { source } = fixture();
  const failingStore = { ...createMemoryStore(), async appendEvents() { throw new Error('db down'); } };
  const stored = await indexStep({ source, store: failingStore, config: CONFIG });
  assert.deepEqual(stored, { ok: false, status: 'store-failed' });
  assert.equal(await failingStore.readCursor(), null, 'the cursor is written only after the rows');
  assert.rejects(() => indexStep({ source, store, config: { ...CONFIG, confirmations: -1 } }));
  assert.rejects(() => indexStep({ source, store, config: { ...CONFIG, maxBlocks: 0 } }));
  assert.equal(RECEIVER.length, 42);
});
