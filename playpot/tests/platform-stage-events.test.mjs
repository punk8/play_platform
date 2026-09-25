import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeEventTopics } from 'viem';
import { STAGE_EVENTS } from '../src/lib/platform/abi.ts';
import { createMemoryStore, decodePlatformLog, indexStep } from '../src/lib/platform/indexer.ts';
import { buildLedger } from '../src/lib/platform/read-model.ts';
import { ADDRESSES, CONFIG, blockHash, encodeLog, txHashOf } from './platform-fixtures.mjs';

// Stages 2 to 5 in the ledger: every contract decoded against its own events, as the compiled contracts emit them.
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));
const ARTIFACT = {
  sale: 'GenesisSale', seats: 'SeatController', houses: 'HouseRegistry', polManager: 'POLManager', partnerManager: 'PartnerDistributionManager',
  partnerDistributor: 'PartnerDistributor', buyback: 'BuybackExecutor', capitalPolicy: 'CapitalAllocationPolicy', nav: 'NAVRegistry',
  issuance: 'IssuanceController', bonds: 'BondDepository', buybackVenue: 'UniswapV3BuybackVenue', potOracle: 'PotPriceOracle',
};
const STAGE_ADDRESSES = Object.freeze({
  seats: '0x0000000000000000000000000000000000000b01', partnerDistributor: '0x0000000000000000000000000000000000000b02',
  buyback: '0x0000000000000000000000000000000000000b03', partnerManager: '0x0000000000000000000000000000000000000b04',
});
const WITH_STAGES = { ...CONFIG, addresses: { ...CONFIG.addresses, ...STAGE_ADDRESSES } };

const typeOf = input => (input.type.startsWith('tuple') ? `(${input.components.map(typeOf).join(',')})${input.type.slice(5)}` : input.type);
const signature = item => `${item.name}(${item.inputs.map(input => `${typeOf(input)}${input.indexed ? ' indexed' : ''}`).join(',')})`;

test('SE01 every stage event the indexer knows is exactly what its contract compiles to', { skip: !existsSync(OUT) && 'the forge build output is not available' }, () => {
  for (const [key, events] of Object.entries(STAGE_EVENTS)) {
    const compiled = JSON.parse(readFileSync(`${OUT}/${ARTIFACT[key]}.sol/${ARTIFACT[key]}.json`, 'utf8')).abi.filter(item => item.type === 'event');
    const known = new Set(compiled.map(signature));
    for (const item of events) assert.ok(known.has(signature(item)), `${ARTIFACT[key]}.${signature(item)} is what the contract emits`);
  }
});

/** A log of a stage contract's own event, encoded as the node returns it. */
function stageLog(contract, event, args, blockNumber, logIndex = 0) {
  const item = STAGE_EVENTS[contract].find(entry => entry.name === event);
  const topics = encodeEventTopics({ abi: [item], eventName: event, args });
  const plain = item.inputs.filter(input => !input.indexed);
  const data = plain.length ? encodeAbiParameters(plain, plain.map(input => args[input.name])) : '0x';
  return { address: STAGE_ADDRESSES[contract], topics, data, blockNumber: BigInt(blockNumber), blockHash: blockHash('main', blockNumber), transactionHash: txHashOf(`${contract}:${event}:${blockNumber}`), logIndex, removed: false };
}

test('SE02 a same-named event is read as its own emitter’s, and a stage contract nobody configured is not read at all', () => {
  // The seat ledger's `ReservationReleased(seats, reservedOpen)` and the controller's `ReservationReleased(id, version)`.
  const seats = decodePlatformLog(stageLog('seats', 'ReservationReleased', { seats: 3n, reservedOpen: 7n }, 5), CONFIG.chainId, WITH_STAGES.addresses);
  assert.deepEqual([seats.contract, seats.name, seats.args], ['seats', 'ReservationReleased', { seats: '3', reservedOpen: '7' }]);
  const controller = decodePlatformLog(encodeLog({ address: ADDRESSES.controller, event: 'ReservationReleased', args: { id: 4n, version: 9n }, blockNumber: 5, blockHashValue: blockHash('main', 5), txHash: txHashOf('c'), logIndex: 1 }), CONFIG.chainId, WITH_STAGES.addresses);
  assert.deepEqual([controller.contract, controller.args], ['controller', { id: '4', version: '9' }]);
  // The partner distributor's `RootFunded(rootId, asset, amount)` is not the reward distributor's `RootFunded(rootId, amount)`.
  const funded = decodePlatformLog(stageLog('partnerDistributor', 'RootFunded', { rootId: 1n, asset: ADDRESSES.unit, amount: 5n }, 6), CONFIG.chainId, WITH_STAGES.addresses);
  assert.deepEqual([funded.contract, funded.args.asset], ['partnerDistributor', ADDRESSES.unit]);
  // Not configured: not read. And a stage contract emitting another contract's event is not ledger data.
  assert.equal(decodePlatformLog(stageLog('seats', 'SeatsReserved', { seats: 1n, reservedOpen: 1n }, 5), CONFIG.chainId, CONFIG.addresses), null);
  const wrongEmitter = { ...stageLog('buyback', 'PermanentlyBurned', { periodId: 1n, amount: 2n, maxSupplyEffectiveAfter: 3n }, 7), address: STAGE_ADDRESSES.seats };
  assert.equal(decodePlatformLog(wrongEmitter, CONFIG.chainId, WITH_STAGES.addresses), null);
});

test('SE03 a struct or an array is kept whole, as JSON with its numbers as strings', () => {
  const limits = decodePlatformLog(stageLog('buyback', 'LimitsSet', { limits: [5_000_000_000n, 1_000_000_000n, 500, 1000, 90_000n] }, 8), CONFIG.chainId, WITH_STAGES.addresses);
  assert.deepEqual(JSON.parse(limits.args.limits), ['5000000000', '1000000000', 500, 1000, '90000']);
  const schedule = decodePlatformLog(stageLog('partnerManager', 'ScheduleRegistered', { scheduleId: 2n, delays: [0n, 2_592_000n] }, 9), CONFIG.chainId, WITH_STAGES.addresses);
  assert.deepEqual(JSON.parse(schedule.args.delays), ['0', '2592000']);
});

test('SE04 the stage-1 books read stage-1 contracts only; stage events stay in the raw ledger', () => {
  const k1 = (address, event, args, blockNumber, seed) => decodePlatformLog(encodeLog({ address, event, args, blockNumber, blockHashValue: blockHash('main', blockNumber), txHash: txHashOf(seed), logIndex: 0 }), CONFIG.chainId, WITH_STAGES.addresses);
  const proposed = k1(ADDRESSES.manager, 'RewardRootProposed', { rootId: 1n, epochId: 1n, protocolId: 1n, bucket: 0, reservationId: 1n, merkleRoot: `0x${'11'.repeat(32)}`, total: 10n, challengeDeadline: 100n }, 5, 'root');
  // The partner distributor funds its operating root 1 with 5: the same name, a `rootId` and an `amount`. Read by name
  // alone it would add 5 to reward root 1's funding.
  const partnerFunded = decodePlatformLog(stageLog('partnerDistributor', 'RootFunded', { rootId: 1n, asset: ADDRESSES.unit, amount: 5n }, 6), CONFIG.chainId, WITH_STAGES.addresses);
  const fundedOf = events => buildLedger({ config: WITH_STAGES, cursor: null, events, snapshots: [], leaves: [] }).roots[0].fundedAtoms;
  assert.equal(fundedOf([proposed, partnerFunded]), '0', 'the operating root’s funding is not the reward root’s');
  // The control: the reward distributor's own funding does count, so the check above can fail.
  const rewardFunded = k1(ADDRESSES.distributor, 'RootFunded', { rootId: 1n, amount: 10n }, 7, 'funded');
  assert.equal(fundedOf([proposed, partnerFunded, rewardFunded]), '10');
  const ledger = buildLedger({ config: WITH_STAGES, cursor: null, events: [proposed, partnerFunded], snapshots: [], leaves: [] });
  assert.ok(ledger.raw.events.some(e => e.contract === 'partnerDistributor'), 'the stage event is in the raw ledger');
});

test('SE05 a real chain never starts indexing from block 0; the local chain may', async () => {
  const source = { head: async () => ({ number: 100, hash: blockHash('main', 100) }), blockHash: async () => null, logs: async () => [], snapshot: async () => ({}) };
  const refused = await indexStep({ source, store: createMemoryStore(), config: { ...CONFIG, startBlock: 0 } });
  assert.deepEqual(refused, { ok: false, status: 'start-block-missing', chainId: CONFIG.chainId });
  const local = await indexStep({ source: { ...source, blockHash: async n => blockHash('main', n) }, store: createMemoryStore(), config: { ...CONFIG, chainId: 31337, startBlock: 0, confirmations: 0, maxBlocks: 10 } });
  assert.equal(local.ok, true);
  assert.equal(local.from, 0);
});
