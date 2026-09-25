/**
 * Platform indexer: one bounded step turns confirmed chain logs into ledger rows (V0.4 p30).
 *
 * Ports: a `LogSource` (the chain) and a `PlatformStore` (the tables). Every step reads the cursor, checks it
 * against the chain, rolls back to the last checkpoint that still matches when the chain reorganised, otherwise
 * indexes at most `maxBlocks` blocks below `head - confirmations`, stores the decoded events idempotently on
 * (chainId, txHash, logIndex), snapshots the chain views at the range end and only then advances the cursor.
 * Port failures are reported as outcomes, never thrown; nothing here loops, waits or remembers between steps.
 */
import { decodeEventLog, type Abi, type Log } from 'viem';
import {
  DAPP_CONTRACTS, EVENT_CONTRACT, PLATFORM_CONTRACTS, platformEventAbi, STAGE_CONTRACTS, STAGE_EVENTS,
  type PlatformContract, type PlatformEventName, type StageContract, type StageEventName,
} from './abi';

export type Hex = `0x${string}`;
/** Stage 1 and Rollpot always; the stage 2 to 5 contracts each only once its address is configured. */
export type PlatformAddresses = Readonly<
  Record<(typeof PLATFORM_CONTRACTS)[number], string> & { pot: string; unit: string; epochs?: string; rounds?: string } & Partial<Record<StageContract, string>>
>;

export type IndexedEvent = Readonly<{
  chainId: number;
  blockNumber: number;
  blockHash: Hex;
  txHash: Hex;
  logIndex: number;
  address: Hex;
  contract: PlatformContract;
  name: PlatformEventName | StageEventName;
  args: Readonly<Record<string, string | number | boolean>>;
}>;

export type Cursor = Readonly<{ chainId: number; blockNumber: number; blockHash: Hex }>;
export type Checkpoint = Cursor;
export type Snapshot = Readonly<{ chainId: number; blockNumber: number; values: Readonly<Record<string, unknown>> }>;
export type StoredLeaf = Readonly<{
  rootId: number;
  allocationId: number;
  beneficiary: string;
  houseId: number;
  asset: string;
  rawAmountAtoms: string;
  trancheId: number;
  proof: readonly string[];
  protocolId: number;
  bucket: number;
}>;

export interface PlatformStore {
  readCursor(): Promise<Cursor | null>;
  writeCursor(cursor: Cursor | null): Promise<void>;
  listCheckpoints(): Promise<readonly Checkpoint[]>;
  addCheckpoint(checkpoint: Checkpoint): Promise<void>;
  /** Removes events, snapshots and checkpoints above `blockNumber`; the cursor is the step's business. */
  rollbackAbove(blockNumber: number): Promise<void>;
  /** Stores rows that are not yet present; returns how many were new. The first write wins. */
  appendEvents(events: readonly IndexedEvent[]): Promise<number>;
  appendSnapshot(snapshot: Snapshot): Promise<void>;
  listEvents(): Promise<readonly IndexedEvent[]>;
  listSnapshots(): Promise<readonly Snapshot[]>;
  /**
   * Writes leaves by `(rootId, allocationId)`, **replacing** what is there. `put`, not `append`: leaves are a
   * projection of a published allocation set, and re-reading that set has to be able to correct them. A claim
   * is verified against the confirmed root on chain, so a stale or corrected leaf can never produce a valid
   * claim - it can only fail to produce one, which is why replacing is the safe direction.
   */
  putLeaves(leaves: readonly StoredLeaf[]): Promise<void>;
  listLeaves(): Promise<readonly StoredLeaf[]>;
}

export type RawLog = Pick<Log, 'address' | 'topics' | 'data' | 'blockNumber' | 'blockHash' | 'transactionHash' | 'logIndex'>;

export interface LogSource {
  head(): Promise<{ number: number; hash: Hex }>;
  blockHash(blockNumber: number): Promise<Hex | null>;
  logs(fromBlock: number, toBlock: number): Promise<readonly RawLog[]>;
  snapshot(blockNumber: number): Promise<Record<string, unknown>>;
}

export type IndexConfig = Readonly<{ chainId: number; confirmations: number; maxBlocks: number; startBlock: number; addresses: PlatformAddresses }>;

export type IndexOutcome = Readonly<
  | { ok: false; status: 'source-failed' | 'store-failed' }
  | { ok: false; status: 'start-block-missing'; chainId: number }
  | { ok: true; status: 'idle'; head: number; safeHead: number }
  | { ok: true; status: 'rolled-back'; head: number; safeHead: number; rolledBackTo: number }
  | { ok: true; status: 'advanced'; from: number; to: number; head: number; safeHead: number; logs: number; stored: number; skipped: number; rolledBackTo: null }
>;

/** The local development chain, where block 0 is the deployment. */
const LOCAL_CHAIN = 31337;

class SourceFailure extends Error {}
class StoreFailure extends Error {}

function count(value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new Error('Indexer configuration is invalid.');
  return value;
}

function contractOf(address: string, addresses: PlatformAddresses): PlatformContract | null {
  const lower = address.toLowerCase();
  for (const key of PLATFORM_CONTRACTS) {
    if (addresses[key]?.toLowerCase() === lower) return key;
  }
  for (const key of DAPP_CONTRACTS) {
    if (addresses[key]?.toLowerCase() === lower) return key;
  }
  for (const key of STAGE_CONTRACTS) {
    if (addresses[key]?.toLowerCase() === lower) return key;
  }
  return null;
}

function isStage(contract: PlatformContract): contract is StageContract {
  return (STAGE_CONTRACTS as readonly string[]).includes(contract);
}

/** A struct or an array (a limits tuple, a schedule's delays) is kept whole, as JSON with its numbers as strings. */
function composite(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value.toLowerCase();
  if (Array.isArray(value)) return value.map(composite);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, composite(v)]));
  return value;
}

function normalize(value: unknown, type: string): string | number | boolean {
  if (type.startsWith('tuple') || type.endsWith(']')) return JSON.stringify(composite(value));
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return type === 'address' || type.startsWith('bytes') ? value.toLowerCase() : value;
  throw new Error('Unsupported log value.');
}

/** Decodes a raw log from a known platform contract; anything else (or anything undecodable) is null. */
export function decodePlatformLog(raw: RawLog, chainId: number, addresses: PlatformAddresses): IndexedEvent | null {
  const contract = contractOf(raw.address, addresses);
  if (contract === null || raw.blockNumber === null || raw.blockHash === null || raw.transactionHash === null || raw.logIndex === null) return null;
  // A stage contract is decoded against its own events only; stage 1 and Rollpot against the shared list, where
  // every name has one emitter.
  const abi: Abi = isStage(contract) ? STAGE_EVENTS[contract] : platformEventAbi;
  let decoded: { eventName: string; args: unknown };
  try {
    decoded = decodeEventLog({ abi, data: raw.data, topics: raw.topics });
  } catch {
    return null;
  }
  const name = decoded.eventName as PlatformEventName | StageEventName;
  if (!isStage(contract) && EVENT_CONTRACT[name as PlatformEventName] !== contract) return null;
  const item = abi.find(entry => entry.type === 'event' && entry.name === name) as
    | Readonly<{ inputs: readonly Readonly<{ name?: string; type: string }>[] }>
    | undefined;
  if (!item) return null;
  const values = (decoded.args ?? {}) as Record<string, unknown>;
  const args: Record<string, string | number | boolean> = {};
  for (const input of item.inputs) {
    if (!input.name || !(input.name in values)) return null;
    args[input.name] = normalize(values[input.name], input.type);
  }
  return Object.freeze({
    chainId,
    blockNumber: Number(raw.blockNumber),
    blockHash: raw.blockHash.toLowerCase() as Hex,
    txHash: raw.transactionHash.toLowerCase() as Hex,
    logIndex: raw.logIndex,
    address: raw.address.toLowerCase() as Hex,
    contract,
    name,
    args: Object.freeze(args),
  });
}

async function fromSource<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new SourceFailure();
  }
}

async function fromStore<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new StoreFailure();
  }
}

/** One indexing step; see the module comment. */
export async function indexStep(deps: { source: LogSource; store: PlatformStore; config: IndexConfig }): Promise<IndexOutcome> {
  const { source, store, config } = deps;
  const confirmations = count(config.confirmations, 0);
  const maxBlocks = count(config.maxBlocks, 1);
  const startBlock = count(config.startBlock, 0);
  const chainId = count(config.chainId, 1);
  try {
    const cursor = await fromStore(() => store.readCursor());
    // A first run from block 0 on a real chain would walk every block the chain ever made before reaching the first
    // one that can hold a platform event; the start is the deployment's first block (the manifest's `firstBlock`).
    if (cursor === null && startBlock === 0 && chainId !== LOCAL_CHAIN) return Object.freeze({ ok: false, status: 'start-block-missing', chainId });
    const head = await fromSource(() => source.head());
    const safeHead = head.number - confirmations;
    if (cursor !== null) {
      const onChain = await fromSource(() => source.blockHash(cursor.blockNumber));
      if (onChain !== cursor.blockHash) {
        // Reorganisation below the cursor: walk the checkpoints down to the last one the chain still agrees with.
        const checkpoints = [...(await fromStore(() => store.listCheckpoints()))].sort((a, b) => b.blockNumber - a.blockNumber);
        let target: Checkpoint | null = null;
        for (const checkpoint of checkpoints) {
          if (checkpoint.blockNumber >= cursor.blockNumber) continue;
          const hash = await fromSource(() => source.blockHash(checkpoint.blockNumber));
          if (hash === checkpoint.blockHash) {
            target = checkpoint;
            break;
          }
        }
        const rolledBackTo = target === null ? 0 : target.blockNumber;
        await fromStore(() => store.rollbackAbove(rolledBackTo));
        await fromStore(() => store.writeCursor(target));
        return Object.freeze({ ok: true, status: 'rolled-back', head: head.number, safeHead, rolledBackTo });
      }
    }
    const from = cursor === null ? startBlock : cursor.blockNumber + 1;
    if (from > safeHead) return Object.freeze({ ok: true, status: 'idle', head: head.number, safeHead });
    const to = Math.min(safeHead, from + maxBlocks - 1);
    const raw = await fromSource(() => source.logs(from, to));
    const events: IndexedEvent[] = [];
    let skipped = 0;
    for (const log of raw) {
      const event = decodePlatformLog(log, chainId, config.addresses);
      if (event === null) skipped++;
      else events.push(event);
    }
    const toHash = await fromSource(() => source.blockHash(to));
    if (toHash === null) throw new SourceFailure();
    const values = await fromSource(() => source.snapshot(to));
    const stored = await fromStore(() => store.appendEvents(events));
    await fromStore(() => store.appendSnapshot({ chainId, blockNumber: to, values: Object.freeze({ ...values }) }));
    await fromStore(() => store.addCheckpoint({ chainId, blockNumber: to, blockHash: toHash }));
    await fromStore(() => store.writeCursor({ chainId, blockNumber: to, blockHash: toHash }));
    return Object.freeze({ ok: true, status: 'advanced', from, to, head: head.number, safeHead, logs: raw.length, stored, skipped, rolledBackTo: null });
  } catch (error) {
    if (error instanceof SourceFailure) return Object.freeze({ ok: false, status: 'source-failed' });
    if (error instanceof StoreFailure) return Object.freeze({ ok: false, status: 'store-failed' });
    throw error;
  }
}

function eventKey(event: Pick<IndexedEvent, 'chainId' | 'txHash' | 'logIndex'>): string {
  return `${event.chainId}:${event.txHash}:${event.logIndex}`;
}

/** One leaf per claim bit: a split allocation has a leaf per tranche under the same allocation id. */
function leafKey(leaf: Pick<StoredLeaf, 'rootId' | 'allocationId' | 'trancheId'>): string {
  return `${leaf.rootId}:${leaf.trancheId}:${leaf.allocationId}`;
}

/** In-memory store for tests and local replays; the same contract as the Postgres store. */
export function createMemoryStore(): PlatformStore {
  let cursor: Cursor | null = null;
  const checkpoints = new Map<number, Checkpoint>();
  const events = new Map<string, IndexedEvent>();
  const snapshots = new Map<number, Snapshot>();
  const leaves = new Map<string, StoredLeaf>();
  const sortedEvents = () => [...events.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  return {
    async readCursor() { return cursor; },
    async writeCursor(next) { cursor = next === null ? null : Object.freeze({ ...next }); },
    async listCheckpoints() { return [...checkpoints.values()].sort((a, b) => a.blockNumber - b.blockNumber); },
    async addCheckpoint(checkpoint) { if (!checkpoints.has(checkpoint.blockNumber)) checkpoints.set(checkpoint.blockNumber, Object.freeze({ ...checkpoint })); },
    async rollbackAbove(blockNumber) {
      for (const [key, event] of events) if (event.blockNumber > blockNumber) events.delete(key);
      for (const key of [...snapshots.keys()]) if (key > blockNumber) snapshots.delete(key);
      for (const key of [...checkpoints.keys()]) if (key > blockNumber) checkpoints.delete(key);
    },
    async appendEvents(rows) {
      let stored = 0;
      for (const row of rows) {
        const key = eventKey(row);
        if (events.has(key)) continue;
        events.set(key, Object.freeze({ ...row, args: Object.freeze({ ...row.args }) }));
        stored++;
      }
      return stored;
    },
    async appendSnapshot(snapshot) { snapshots.set(snapshot.blockNumber, Object.freeze({ ...snapshot, values: Object.freeze({ ...snapshot.values }) })); },
    async listEvents() { return sortedEvents(); },
    async listSnapshots() { return [...snapshots.values()].sort((a, b) => a.blockNumber - b.blockNumber); },
    async putLeaves(rows) { for (const row of rows) leaves.set(leafKey(row), Object.freeze({ ...row, proof: Object.freeze([...row.proof]) })); },
    async listLeaves() { return [...leaves.values()].sort((a, b) => a.rootId - b.rootId || a.allocationId - b.allocationId || a.trancheId - b.trancheId); },
  };
}
