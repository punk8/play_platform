// Shared fixtures for the platform ledger tests: a small in-memory chain whose logs are ABI-encoded exactly as
// the contracts emit them, so decoding is exercised for real.
import { encodeAbiParameters, encodeEventTopics, keccak256, stringToHex } from 'viem';
import { platformEventAbi } from '../src/lib/platform/abi.ts';

export const CHAIN_ID = 46630;
export const ADDRESSES = Object.freeze({
  registry: '0x0000000000000000000000000000000000000a01',
  collector: '0x0000000000000000000000000000000000000a02',
  vault: '0x0000000000000000000000000000000000000a03',
  controller: '0x0000000000000000000000000000000000000a04',
  reserve: '0x0000000000000000000000000000000000000a05',
  manager: '0x0000000000000000000000000000000000000a06',
  distributor: '0x0000000000000000000000000000000000000a07',
  pot: '0x0000000000000000000000000000000000000907',
  unit: '0x0000000000000000000000000000000000000c0d',
});
export const ALICE = '0x00000000000000000000000000000000000a11ce';
export const BOB = '0x0000000000000000000000000000000000000b0b';
export const OPERATOR = '0x00000000000000000000000000000000000d0be1';
export const RECEIVER = '0x000000000000000000000000000000000000ec01';
export const T0 = 1_800_000_000;
export const EPOCH_LENGTH = 30 * 86400;

export function blockHash(chain, number) {
  return keccak256(stringToHex(`${chain}:${number}`));
}

const abiByName = new Map(platformEventAbi.map(item => [item.name, item]));

/** Encodes one log the way the node returns it: topics for indexed inputs, ABI-encoded data for the rest. */
export function encodeLog({ address, event, args, blockNumber, blockHashValue, txHash, logIndex }) {
  const item = abiByName.get(event);
  if (!item) throw new Error(`unknown event ${event}`);
  const topics = encodeEventTopics({ abi: [item], eventName: event, args });
  const plain = item.inputs.filter(input => !input.indexed);
  const data = plain.length ? encodeAbiParameters(plain, plain.map(input => args[input.name])) : '0x';
  return { address, topics, data, blockNumber: BigInt(blockNumber), blockHash: blockHashValue, transactionHash: txHash, logIndex, removed: false };
}

export function txHashOf(seed) {
  return keccak256(stringToHex(`tx:${seed}`));
}

/** A forkable in-memory chain: `chains` maps a fork label to { head, logs: [{ event, address, args, blockNumber }] }. */
export function memorySource({ head, logs, forkLabel = 'main', forkAt = Infinity, forkLogs = [], snapshotValues = () => ({}) }) {
  let label = forkLabel;
  let forkPoint = forkAt;
  let extra = forkLogs;
  let currentHead = head;
  const calls = { logs: 0, head: 0 };
  function hashAt(number) {
    return number >= forkPoint ? blockHash(`fork-${label}`, number) : blockHash('main', number);
  }
  function encodedLogs() {
    const all = [...logs, ...(forkPoint === Infinity ? [] : extra)].filter(log => forkPoint === Infinity || log.blockNumber < forkPoint || log.fork === label);
    return all.map((log, index) => encodeLog({ ...log, blockHashValue: hashAt(log.blockNumber), txHash: txHashOf(`${log.blockNumber}:${index}`), logIndex: log.logIndex ?? index }));
  }
  return {
    calls,
    setHead(next) { currentHead = next; },
    fork({ at, label: next, logs: replacement }) { forkPoint = at; label = next; extra = replacement; },
    async head() { calls.head++; return { number: currentHead, hash: hashAt(currentHead) }; },
    async blockHash(number) { return number <= currentHead ? hashAt(number) : null; },
    async logs(from, to) {
      calls.logs++;
      return encodedLogs().filter(log => Number(log.blockNumber) >= from && Number(log.blockNumber) <= to);
    },
    async snapshot(number) {
      return { blockTimestamp: String(T0 + number * 12), ...snapshotValues(number) };
    },
  };
}

export function baseLogs() {
  return [
    { blockNumber: 2, address: ADDRESSES.registry, event: 'ProtocolRegistered', args: { protocolId: 1n, receiver: RECEIVER } },
    { blockNumber: 2, address: ADDRESSES.registry, event: 'ProtocolConfigured', args: { protocolId: 1n, configVersion: 1, agreementHash: keccak256(stringToHex('rollpot-agreement')), revenueScopeHash: keccak256(stringToHex('rollpot-scope')), contributionRateBps: 1500, termEnd: BigInt(T0 + 365 * 86400), settlementPolicy: 0 } },
    { blockNumber: 4, address: ADDRESSES.collector, event: 'RevenueContributed', args: { protocolId: 1n, asset: ADDRESSES.unit, amount: 15_000_000n, epochId: 1n } },
    { blockNumber: 7, address: ADDRESSES.collector, event: 'RevenueContributed', args: { protocolId: 1n, asset: ADDRESSES.unit, amount: 9_000_000n, epochId: 1n } },
    { blockNumber: 9, address: ADDRESSES.unit, event: 'RevenueContributed', args: { protocolId: 1n, asset: ADDRESSES.unit, amount: 1n, epochId: 1n } },
    { blockNumber: 12, address: ADDRESSES.controller, event: 'MonthCheckpointed', args: { monthId: 2n, completeSupply: 10_000_000n * 10n ** 18n } },
    { blockNumber: 12, address: ADDRESSES.controller, event: 'CapitalCommitted', args: { id: 1n, bucket: 0, protocolId: 1n, epochId: 1n, monthId: 2n, amount: 150n * 10n ** 18n, version: 8n } },
    { blockNumber: 12, address: ADDRESSES.manager, event: 'RewardRootProposed', args: { rootId: 1n, epochId: 1n, protocolId: 1n, bucket: 0, reservationId: 1n, merkleRoot: keccak256(stringToHex('root-1')), total: 150n * 10n ** 18n, challengeDeadline: BigInt(T0 + 40 * 86400) } },
    { blockNumber: 14, address: ADDRESSES.controller, event: 'ReservationConfirmed', args: { id: 1n, version: 9n } },
    { blockNumber: 14, address: ADDRESSES.reserve, event: 'Released', args: { reservationId: 1n, to: ADDRESSES.distributor, amount: 150n * 10n ** 18n, by: ADDRESSES.manager } },
    { blockNumber: 14, address: ADDRESSES.distributor, event: 'RootFunded', args: { rootId: 1n, amount: 150n * 10n ** 18n } },
    { blockNumber: 14, address: ADDRESSES.manager, event: 'RewardRootConfirmed', args: { rootId: 1n, reservationId: 1n, total: 150n * 10n ** 18n, confirmedAt: BigInt(T0 + 40 * 86400) } },
    { blockNumber: 16, address: ADDRESSES.distributor, event: 'RewardClaimed', args: { rootId: 1n, allocationId: 2n, beneficiary: ALICE, recipient: ALICE, trancheId: 0n, amount: 63n * 10n ** 18n } },
    { blockNumber: 18, address: ADDRESSES.collector, event: 'RevenueContributed', args: { protocolId: 1n, asset: ADDRESSES.unit, amount: 30_000_000n, epochId: 2n } },
    { blockNumber: 18, address: ADDRESSES.vault, event: 'Withdrawn', args: { asset: ADDRESSES.unit, to: OPERATOR, amount: 4_000_000n, by: ADDRESSES.controller } },
  ];
}

export function snapshotValuesAt(number) {
  return {
    completeSupply: (10_000_000n * 10n ** 18n).toString(),
    totalSupply: (10_000_000n * 10n ** 18n).toString(),
    committedNotMinted: '0',
    maxSupplyEffective: (12_000_000n * 10n ** 18n).toString(),
    reserveBalance: (number >= 14 ? 2_000_000n * 10n ** 18n - 150n * 10n ** 18n : 2_000_000n * 10n ** 18n).toString(),
    distributorLiability: (number >= 16 ? 87n * 10n ** 18n : number >= 14 ? 150n * 10n ** 18n : 0n).toString(),
    vaultBalances: [{ asset: ADDRESSES.unit, amount: (number >= 18 ? 50_000_000n : number >= 7 ? 24_000_000n : number >= 4 ? 15_000_000n : 0n).toString() }],
    currentEpoch: String(number >= 12 ? 2 : 1),
    monthId: String(number >= 12 ? 2 : 1),
    monthlyCap: (200_000n * 10n ** 18n).toString(),
    monthlyCommitted: (number >= 12 ? 150n * 10n ** 18n : 0n).toString(),
    bucketBudgets: [(1_000_000n * 10n ** 18n).toString(), '0', '0', (200_000n * 10n ** 18n).toString()],
    bucketCommitted: [(number >= 12 ? 150n * 10n ** 18n : 0n).toString(), '0', '0', '0'],
    ledgerVersion: String(number >= 14 ? 9 : number >= 12 ? 8 : 7),
  };
}

export const LEAVES = Object.freeze([
  { rootId: 1, allocationId: 0, beneficiary: BOB, houseId: 0, asset: ADDRESSES.pot, rawAmountAtoms: (31500n * 10n ** 15n).toString(), trancheId: 0, proof: ['0x' + '11'.repeat(32)], protocolId: 1, bucket: 0 },
  { rootId: 1, allocationId: 2, beneficiary: ALICE, houseId: 0, asset: ADDRESSES.pot, rawAmountAtoms: (63n * 10n ** 18n).toString(), trancheId: 0, proof: ['0x' + '22'.repeat(32), '0x' + '33'.repeat(32)], protocolId: 1, bucket: 0 },
  { rootId: 1, allocationId: 3, beneficiary: OPERATOR, houseId: 0, asset: ADDRESSES.pot, rawAmountAtoms: (45n * 10n ** 18n).toString(), trancheId: 0, proof: [], protocolId: 1, bucket: 0 },
]);

export const CONFIG = Object.freeze({
  chainId: CHAIN_ID,
  confirmations: 5,
  maxBlocks: 5,
  startBlock: 1,
  addresses: ADDRESSES,
  epoch: { t0: T0, length: EPOCH_LENGTH },
  assets: { unit: { address: ADDRESSES.unit, symbol: 'U', decimals: 6 }, pot: { address: ADDRESSES.pot, symbol: 'POT', decimals: 18 } },
  policy: { retainedBps: 0, buybackBps: 0, polBps: 0, growthBps: 0, partnerBps: 0 },
  costs: [],
});
