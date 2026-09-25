/**
 * The chain side of the platform operator: reads with `cacheTime: 0` (a step reads, then acts, and a reused block
 * number would let it act on the chain as it was before its own last transaction), and exactly the writes each
 * job needs, each with the key of the role that job holds.
 *
 * Keys arrive from the caller's environment and are used here only. Addresses come from the deployment manifest
 * (`run-platform-deploy.ts verify` writes it), so the operator can never be pointed at a contract the deployment
 * did not create.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, parseAbiItem,
  type Abi, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport,
} from 'viem';
import { createRelayTransport } from '../drand-relay-transport/index';
import { runFulfilmentStep } from '../drand-fulfilment-step/index';
import type { EpochDeps, EpochRecord, PriceReading } from './epoch';
import type { PlayAction, PlayPrice, PlayRead, PlayRoundRead } from './play';
import { DRAW_STATUS, GENESIS_ROUNDS, PLAY_PHASE } from './play';

export type Manifest = Readonly<{ chainId: number; addresses: Readonly<Record<string, string>>; firstBlock: number | null }>;

export function readManifest(file: string): Manifest {
  const json = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
  if (!Number.isSafeInteger(json.chainId) || typeof json.addresses !== 'object') throw new Error(`${file} is not a deployment manifest`);
  return json;
}

export function loadAbis(outDir: string): (artifact: string) => Abi {
  const cache = new Map<string, Abi>();
  return name => {
    let abi = cache.get(name);
    if (!abi) {
      abi = (JSON.parse(readFileSync(`${outDir}/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi }).abi;
      cache.set(name, abi);
    }
    return abi;
  };
}

export type Clients = Readonly<{ chain: Chain; pub: PublicClient<Transport, Chain>; rpcUrl: string; abi: (artifact: string) => Abi; at: (key: string) => Address }>;

/** The part of a public client the read floor needs. */
export type FloorClient = Readonly<{
  getBlockNumber: (options?: { cacheTime?: number }) => Promise<bigint>;
  readContract: (args: Record<string, unknown>) => Promise<unknown>;
  simulateContract: (args: Record<string, unknown>) => Promise<unknown>;
  getLogs: (args: Record<string, unknown>) => Promise<unknown>;
  waitForTransactionReceipt: (args: Record<string, unknown>) => Promise<{ blockNumber: bigint }>;
}>;

/** How a node behind the load balancer says it has not reached the block it was asked about. */
export function isLagging(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${(error as { details?: string }).details ?? ''}` : String(error);
  return /missing or invalid parameters|header not found|unknown block|block not found|block number .* (is )?(greater|higher) than|beyond (the )?(current )?head/i.test(text);
}

export type ReadFloorOptions = Readonly<{ windowMs: number; attempts: number; pauseMs: number; now: () => number; sleep: (ms: number) => Promise<void> }>;

const FLOOR_DEFAULTS: ReadFloorOptions = { windowMs: 60_000, attempts: 20, pauseMs: 500, now: () => Date.now(), sleep: ms => new Promise(r => setTimeout(r, ms)) };

/**
 * A client whose reads cannot come from before this process's own last transaction. A load-balanced RPC may answer
 * a read from a node that has not yet seen the block a receipt just came from — the testnet rehearsal of 2026-09-23
 * met it: a ledger version read one block stale, and a transaction built on it was refused by the version guard.
 * For `windowMs` after each receipt, a read or a simulation that names no block is taken at a block no older than
 * that receipt's; outside the window, reads go to the latest block as before. A node that has not reached a block
 * it is asked about answers with an error (on this RPC, "Missing or invalid parameters"), and every read and log
 * query is asked again shortly rather than failing the job's step. The
 * contracts' own guards (expected ids and versions) already make a stale read fail safe; this makes it not fail, so
 * a job does not report "something else proposed a root" about its own root.
 */
export function withReadFloor<C extends FloorClient>(client: C, options: Partial<ReadFloorOptions> = {}): C {
  const o = { ...FLOOR_DEFAULTS, ...options };
  const floor = { block: BigInt(0), at: 0 };
  const atLeastFloor = async (): Promise<bigint | null> => {
    if (floor.block === BigInt(0) || o.now() - floor.at > o.windowMs) return null;
    for (let attempt = 1; attempt <= o.attempts; attempt++) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (head >= floor.block) return head;
      await o.sleep(o.pauseMs);
    }
    throw new Error(`the RPC stayed behind block ${floor.block}, where this operator's last transaction is`);
  };
  // A block another node has not reached yet is answered with an error, not a stale value; ask again shortly.
  const patient = async <T,>(call: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error) {
        if (!isLagging(error) || attempt >= o.attempts) throw error;
        await o.sleep(o.pauseMs);
      }
    }
  };
  const pinned = (name: 'readContract' | 'simulateContract') => async (args: Record<string, unknown>) => {
    if (args.blockNumber !== undefined || args.blockTag !== undefined) return patient(() => client[name](args));
    const blockNumber = await atLeastFloor();
    return patient(() => client[name](blockNumber === null ? args : { ...args, blockNumber }));
  };
  const readContract = pinned('readContract');
  const simulateContract = pinned('simulateContract');
  const getLogs = async (args: Record<string, unknown>) => patient(() => client.getLogs(args));
  const waitForTransactionReceipt = async (args: Record<string, unknown>) => {
    const receipt = await client.waitForTransactionReceipt(args);
    if (receipt.blockNumber > floor.block) floor.block = receipt.blockNumber;
    floor.at = o.now();
    return receipt;
  };
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === 'readContract') return readContract;
      if (property === 'simulateContract') return simulateContract;
      if (property === 'getLogs') return getLogs;
      if (property === 'waitForTransactionReceipt') return waitForTransactionReceipt;
      return Reflect.get(target, property, receiver);
    },
  });
}

export function clients(rpcUrl: string, manifest: Manifest, outDir: string): Clients {
  const chain = defineChain({ id: manifest.chainId, name: `chain ${manifest.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const raw = createPublicClient({ chain, cacheTime: 0, pollingInterval: 1_000, transport: http(rpcUrl, { retryCount: 3, retryDelay: 1000, timeout: 60_000 }) }) as PublicClient<Transport, Chain>;
  const pub = withReadFloor(raw as unknown as FloorClient) as unknown as PublicClient<Transport, Chain>;
  const at = (key: string): Address => {
    const found = manifest.addresses[key];
    if (!found) throw new Error(`the manifest has no "${key}"; is its stage deployed?`);
    return found as Address;
  };
  return { chain, pub, rpcUrl, abi: loadAbis(outDir), at };
}

export async function send(c: Clients, account: Account, to: Address, artifact: string, functionName: string, args: readonly unknown[]): Promise<Hex> {
  const abi = c.abi(artifact);
  // Simulated first: a call the contract refuses costs a read, not a transaction.
  await c.pub.simulateContract({ account, address: to, abi, functionName, args: args as unknown[] });
  const wallet = createWalletClient({ account, chain: c.chain, transport: http(c.rpcUrl) });
  const hash = await wallet.sendTransaction({ account, chain: c.chain, to, data: encodeFunctionData({ abi, functionName, args: args as unknown[] }) });
  const receipt = await c.pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (receipt.status !== 'success') throw new Error(`${artifact}.${functionName} reverted after mining (${hash})`);
  return hash;
}

export async function read<T>(c: Clients, key: string, artifact: string, functionName: string, args: readonly unknown[] = []): Promise<T> {
  return (await c.pub.readContract({ address: c.at(key), abi: c.abi(artifact), functionName, args: args as unknown[] })) as T;
}

// ---------------------------------------------------------------------------------------------------------------
// The beacon: every frozen round whose drand round is due gets its signature delivered. `fulfill` is permissionless.

export type BeaconConfig = Readonly<{ relays: readonly string[]; relayTimeoutMs: number; lookBack: number }>;

export async function beaconStep(c: Clients, account: Account, config: BeaconConfig): Promise<Readonly<{ line: string; tx?: Hex }>> {
  const current = Number(await read<bigint>(c, 'rounds', 'DailypotRounds', 'currentRoundId'));
  const chainTime = Number((await c.pub.getBlock({ blockTag: 'latest' })).timestamp);
  const transport = createRelayTransport({ relays: [...config.relays], timeoutMs: config.relayTimeoutMs, fetchImpl: globalThis.fetch });
  for (let roundId = Math.max(1, current - config.lookBack); roundId <= current; roundId++) {
    const round = await read<{ status: number }>(c, 'rounds', 'DailypotRounds', 'getRound', [BigInt(roundId)]);
    if (DRAW_STATUS[round.status] !== 'frozen') continue;
    const key = await read<Hex>(c, 'rounds', 'DailypotRounds', 'roundKey', [BigInt(roundId)]);
    const binding = await read<readonly [bigint, bigint, Hex, bigint, boolean]>(c, 'randomness', 'RoundRandomness', 'bindings', [key]);
    const outcome = await read<readonly [Hex, bigint, boolean, boolean]>(c, 'randomness', 'RoundRandomness', 'outcomes', [key]);
    const run = await runFulfilmentStep({ binding: { roundKey: key, targetRound: binding[0].toString(), fulfilled: outcome[3] }, nowSeconds: String(chainTime) }, {
      transport,
      submit: async (request: { roundKey: string; targetRound: string; signature: readonly [string, string] }) =>
        send(c, account, c.at('randomness'), 'RoundRandomness', 'fulfill', [request.roundKey, [BigInt(request.signature[0]), BigInt(request.signature[1])]]),
    });
    if (run.status === 'submitted') return { line: `delivered drand round ${binding[0]} for round ${roundId}`, tx: run.txHash as Hex };
    if (run.status === 'failed') throw new Error(`round ${roundId}: the beacon step failed (${run.reason})`);
    return { line: `round ${roundId}: ${run.reason}` };
  }
  return { line: 'no frozen round is waiting for its beacon' };
}

// ---------------------------------------------------------------------------------------------------------------
// $PLAY: read the season's rounds; send the one action the decision picked.

/**
 * Reads every ended round of the season from `from`, the first round not known to be confirmed. Every one of them is
 * read, not only the oldest: a round that waits must not hide the rounds behind it (ISOLATE-01).
 */
export async function playRead(c: Clients, price: PlayPrice, batch: number, waiting: readonly string[], from = 1): Promise<PlayRead> {
  const seasonOpen = (await read<bigint>(c, 'playSeason', 'PlaySeason', 'seasonId')) !== BigInt(0);
  const current = Number(await read<bigint>(c, 'rounds', 'DailypotRounds', 'currentRoundId'));
  const t0 = Number(await read<bigint>(c, 'rounds', 'DailypotRounds', 'T0'));
  const period = Number(await read<bigint>(c, 'rounds', 'DailypotRounds', 'PERIOD'));
  const now = Number((await c.pub.getBlock({ blockTag: 'latest' })).timestamp);
  const rounds: PlayRoundRead[] = [];
  // The current round is still open for purchases: every round before it has ended.
  for (let roundId = Math.max(1, from); roundId <= Math.min(current - 1, GENESIS_ROUNDS); roundId++) {
    const endsAt = t0 + roundId * period;
    const state = await read<{ phase: number; tallied: bigint; delivered: bigint }>(c, 'playSeason', 'PlaySeason', 'roundStateOf', [BigInt(roundId)]);
    if (PLAY_PHASE[state.phase] === 'confirmed') {
      rounds.push({ roundId, draw: 'settled', phase: 'confirmed', tallied: 0, purchases: 0, delivered: 0, wallets: 0, endsAt, priced: price.kind === 'adapter' ? true : null });
      continue;
    }
    const round = await read<{ status: number }>(c, 'rounds', 'DailypotRounds', 'getRound', [BigInt(roundId)]);
    const priced = price.kind === 'adapter'
      ? (await read<{ id: bigint }>(c, 'playPriceAdapter', 'PlayPriceAdapter', 'snapshotOf', [BigInt(roundId)])).id !== BigInt(0)
      : null;
    rounds.push({
      roundId, draw: DRAW_STATUS[round.status], phase: PLAY_PHASE[state.phase],
      tallied: Number(state.tallied), purchases: Number(await read<bigint>(c, 'rounds', 'DailypotRounds', 'purchaseCount', [BigInt(roundId)])),
      delivered: Number(state.delivered), wallets: Number(await read<bigint>(c, 'playSeason', 'PlaySeason', 'walletCount', [BigInt(roundId)])),
      endsAt, priced,
    });
  }
  return { seasonOpen, now, rounds, price, batch, waiting };
}

/** A round step a contract refused, kept where the operator runs so a restart remembers it and a person can read it. */
export type PlayPendingEntry = Readonly<{ roundId: number; step: string; reason: string; firstSeen: number; lastSeen: number; retryAt: number }>;

export function readPlayPending(file: string): Record<string, PlayPendingEntry> {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, PlayPendingEntry>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

export function writePlayPending(file: string, pending: Readonly<Record<string, PlayPendingEntry>>): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(pending, null, 2)}\n`);
}

/** Sends the action. Only a fixed price needs a key with a role; every other step is open to anyone. */
export async function playSend(c: Clients, keys: Readonly<{ price?: Account; anyone: Account }>, action: PlayAction): Promise<Hex | null> {
  const season = c.at('playSeason');
  switch (action.kind) {
    case 'record': return send(c, keys.anyone, c.at('playPriceAdapter'), 'PlayPriceAdapter', 'record', [BigInt(action.roundId)]);
    case 'tally': return send(c, keys.anyone, season, 'PlaySeason', 'tally', [BigInt(action.roundId), BigInt(action.max)]);
    case 'confirm-empty': return send(c, keys.anyone, season, 'PlaySeason', 'confirmEmpty', [BigInt(action.roundId)]);
    case 'open':
      if (!keys.price) throw new Error('a fixed PLAY price needs the price key');
      return send(c, keys.price, season, 'PlaySeason', 'open', [BigInt(action.roundId), BigInt(action.priceScaled)]);
    case 'open-priced': return send(c, keys.anyone, c.at('playPriceAdapter'), 'PlayPriceAdapter', 'open', [BigInt(action.roundId)]);
    case 'deliver': return send(c, keys.anyone, season, 'PlaySeason', 'deliver', [BigInt(action.roundId), BigInt(action.max)]);
    case 'confirm': return send(c, keys.anyone, season, 'PlaySeason', 'confirm', [BigInt(action.roundId)]);
    default: return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Epoch rewards.

const REVENUE_CONTRIBUTED = parseAbiItem('event RevenueContributed(uint256 indexed protocolId, address indexed asset, uint256 amount, uint64 indexed epochId)');
const TICKETS_BOUGHT = parseAbiItem('event TicketsBought(uint256 indexed roundId, address indexed buyer, uint256 firstTicket, uint256 count, uint256 amount)');

/** The first block whose timestamp is at or after `time`, by bisection between `low` and `high`. */
export async function blockAtOrAfter(pub: PublicClient<Transport, Chain>, time: number, low: number, high: number): Promise<number> {
  let lo = low;
  let hi = high;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const block = await pub.getBlock({ blockNumber: BigInt(mid) });
    if (Number(block.timestamp) < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function logsInChunks<T>(fetch: (from: bigint, to: bigint) => Promise<T[]>, fromBlock: number, toBlock: number, chunk: number): Promise<T[]> {
  const out: T[] = [];
  for (let from = fromBlock; from <= toBlock; from += chunk) out.push(...(await fetch(BigInt(from), BigInt(Math.min(toBlock, from + chunk - 1)))));
  return out;
}

export type PriceSource = Readonly<
  | { kind: 'none' }
  | { kind: 'fixed'; priceScaled: string; evidenceHash: string }
  | { kind: 'nav-registry'; maxAgeSeconds: number; scaleDivisor: string }
  /** The POT oracle's time-weighted price over `windowSeconds`, read as of the epoch's last block (V0.4 p20's p). */
  | { kind: 'pot-oracle'; windowSeconds: number; scaleDivisor: string }
>;

/**
 * Whether a failed read was the contract's own refusal. A refusal means there is no price the contract stands
 * behind, and the engine pauses, which is the rule. Anything else (a timeout, a node that dropped the state) is the
 * transport's, and the step fails so the next cycle asks again: a network error must not cost an epoch its rewards.
 * Walked by name, not by class, for the reason `describeError` gives.
 */
export function isContractRefusal(error: unknown): boolean {
  let cause: unknown = error;
  for (let depth = 0; depth < 10 && cause !== null && typeof cause === 'object'; depth++) {
    if ((cause as { name?: string }).name === 'ContractFunctionRevertedError') return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

export type EpochChainConfig = Readonly<{
  stateDir: string;
  /** The deployment's first block (from the manifest); nothing of the platform exists before it. */
  firstBlock: number;
  unit: Address;
  dailypotProtocolId: number;
  logChunk: number;
  market: PriceSource;
  nav: PriceSource;
  /** Where the claim proofs go: the platform database, or (for a local rehearsal) a JSON file. */
  publish: (leaves: readonly Readonly<Record<string, unknown>>[]) => Promise<void>;
}>;

function recordFile(dir: string, epochId: number): string {
  return path.join(dir, `epoch-${String(epochId).padStart(5, '0')}.json`);
}

const bigintJson = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

export function epochDeps(c: Clients, publisher: Account, anyone: Account, config: EpochChainConfig): EpochDeps {
  mkdirSync(config.stateDir, { recursive: true });
  const priceOf = async (source: PriceSource, block: number): Promise<{ value: string | null; block: number | null }> => {
    if (source.kind === 'none') return { value: null, block: null };
    if (source.kind === 'fixed') return { value: source.priceScaled, block };
    if (source.kind === 'pot-oracle') {
      try {
        // As of the epoch's last block, so a replay reads the same figure. That block's state must still be served,
        // as the NAV job's must: the operator's RPC keeps history (OPERATIONS-MANUAL §6.3).
        const reading = await c.pub.readContract({ address: c.at('potOracle'), abi: c.abi('PotPriceOracle'), functionName: 'price', args: [source.windowSeconds], blockNumber: BigInt(block) }) as { unitPerPot: bigint };
        return { value: (reading.unitPerPot / BigInt(source.scaleDivisor)).toString(), block };
      } catch (error) {
        if (!isContractRefusal(error)) throw error;
        return { value: null, block: null }; // a market too young, a stale feed: no price, and the engine pauses
      }
    }
    try {
      // Stamped with the last block the snapshot describes, not the epoch's: the engine's `maxAgeBlocks` then measures
      // how old the backing it uses is, and the record names which snapshot it was.
      const snapshot = await read<{ backingPerPot: bigint; toBlock: bigint }>(c, 'nav', 'NAVRegistry', 'latestValid', [BigInt(source.maxAgeSeconds)]);
      return { value: (snapshot.backingPerPot / BigInt(source.scaleDivisor)).toString(), block: Number(snapshot.toBlock) };
    } catch (error) {
      if (!isContractRefusal(error)) throw error;
      return { value: null, block: null }; // no valid NAV: the engine pauses, which is the rule
    }
  };
  return {
    chainTime: async () => Number((await c.pub.getBlock({ blockTag: 'latest' })).timestamp),
    calendar: async () => ({
      t0: Number(await read<bigint>(c, 'epochs', 'EpochManager', 'T0')),
      length: Number(await read<bigint>(c, 'epochs', 'EpochManager', 'EPOCH_LENGTH')),
      currentEpoch: Number(await read<bigint>(c, 'epochs', 'EpochManager', 'currentEpoch')),
    }),
    monthCheckpointed: async epochId => read<boolean>(c, 'controller', 'CapitalAllocationController', 'monthCheckpointed', [BigInt(epochId)]),
    scheduleTranches: async scheduleId => (await read<readonly bigint[]>(c, 'rootManager', 'RewardRootManager', 'scheduleOf', [BigInt(scheduleId)])).length,
    checkpoint: async epochId => send(c, anyone, c.at('controller'), 'CapitalAllocationController', 'checkpointEpoch', [BigInt(epochId)]),
    facts: async (epochId, windowStart, windowEnd) => {
      const head = Number(await c.pub.getBlockNumber({ cacheTime: 0 }));
      const start = await blockAtOrAfter(c.pub, windowStart, config.firstBlock, head);
      const endExclusive = await blockAtOrAfter(c.pub, windowEnd, start, head + 1);
      const toBlock = Math.max(start, endExclusive - 1);
      // The collector attributes a sweep to the epoch the chain is in when it happens, so every contribution of
      // this epoch lies inside its window; the epoch filter is still applied, by the indexed topic.
      const contributions = (await logsInChunks(
        (from, to) => c.pub.getLogs({ address: c.at('collector'), event: REVENUE_CONTRIBUTED, args: { epochId: BigInt(epochId) }, fromBlock: from, toBlock: to }),
        start, toBlock, config.logChunk,
      )).map(log => ({ txHash: log.transactionHash!, amountAtoms: log.args.amount!.toString(), epochId: Number(log.args.epochId), protocolId: Number(log.args.protocolId) }));
      const tickets = (await logsInChunks(
        (from, to) => c.pub.getLogs({ address: c.at('rounds'), event: TICKETS_BOUGHT, fromBlock: from, toBlock: to }),
        start, toBlock, config.logChunk,
      )).map(log => ({ roundId: Number(log.args.roundId), buyer: log.args.buyer!, amountAtoms: log.args.amount!.toString() }));
      const history: Record<number, { epochId: number; contributionAtoms: string }[]> = { [config.dailypotProtocolId]: [] };
      for (let previous = Math.max(1, epochId - 3); previous < epochId; previous++) {
        history[config.dailypotProtocolId].push({ epochId: previous, contributionAtoms: (await read<bigint>(c, 'collector', 'RevenueCollector', 'contributed', [BigInt(config.dailypotProtocolId), config.unit, BigInt(previous)])).toString() });
      }
      const currentEpoch = BigInt(await read<bigint>(c, 'epochs', 'EpochManager', 'currentEpoch'));
      const [appBudget, appCommitted, launchBudget, launchCommitted, monthlyCap, monthlyCommitted, ledgerVersion, rootCount] = await Promise.all([
        read<bigint>(c, 'controller', 'CapitalAllocationController', 'bucketBudget', [BigInt(0)]),
        read<bigint>(c, 'controller', 'CapitalAllocationController', 'bucketCommitted', [BigInt(0)]),
        read<bigint>(c, 'controller', 'CapitalAllocationController', 'bucketBudget', [BigInt(3)]),
        read<bigint>(c, 'controller', 'CapitalAllocationController', 'bucketCommitted', [BigInt(3)]),
        read<bigint>(c, 'controller', 'CapitalAllocationController', 'monthlyCap', [currentEpoch]),
        read<bigint>(c, 'controller', 'CapitalAllocationController', 'monthlyRewardCommitted', [currentEpoch]),
        read<bigint>(c, 'controller', 'CapitalAllocationController', 'ledgerVersion'),
        read<bigint>(c, 'rootManager', 'RewardRootManager', 'rootCount'),
      ]);
      const appLeft = appBudget - appCommitted;
      const monthLeft = monthlyCap - monthlyCommitted;
      return {
        fromBlock: start, toBlock, contributions, tickets, history,
        appAvailableAtoms: (appLeft < monthLeft ? appLeft : monthLeft).toString(),
        launchBudgetLeftAtoms: (launchBudget - launchCommitted).toString(),
        rootCount: Number(rootCount), ledgerVersion: Number(ledgerVersion),
        distributor: c.at('rewardDistributor'), pot: c.at('pot'),
      };
    },
    prices: async (block): Promise<PriceReading> => {
      const market = await priceOf(config.market, block);
      const nav = await priceOf(config.nav, block);
      return { marketReferencePriceScaled: market.value, marketBlock: market.block, navScaled: nav.value, navBlock: nav.block };
    },
    activeRoot: async (protocolId, epochId, bucket) => {
      const key = await read<Hex>(c, 'rootManager', 'RewardRootManager', 'rootKey', [BigInt(protocolId), BigInt(epochId), bucket]);
      return Number(await read<bigint>(c, 'rootManager', 'RewardRootManager', 'activeRootOf', [key]));
    },
    live: async () => ({
      rootCount: Number(await read<bigint>(c, 'rootManager', 'RewardRootManager', 'rootCount')),
      ledgerVersion: Number(await read<bigint>(c, 'controller', 'CapitalAllocationController', 'ledgerVersion')),
    }),
    propose: async input => send(c, publisher, c.at('rootManager'), 'RewardRootManager', 'propose', [{
      rootId: BigInt(input.rootId as number), epochId: BigInt(input.epochId as number), protocolId: BigInt(input.protocolId as number), bucket: input.bucket as number,
      total: BigInt(input.total as string), leafCount: BigInt(input.leafCount as number), merkleRoot: input.merkleRoot as Hex, snapshotHash: input.snapshotHash as Hex,
      calculationVersion: input.calculationVersion as Hex, rightsVersion: input.rightsVersion as Hex, eligibilityVersion: input.eligibilityVersion as Hex,
      scheduleId: BigInt(input.scheduleId as number), expectedLedgerVersion: BigInt(input.expectedLedgerVersion as number),
    }]),
    publishLeaves: config.publish,
    writeConfirmFile: async (epochId, rootIds) => {
      const manager = c.at('rootManager');
      const abi = c.abi('RewardRootManager');
      let deadline = 0;
      for (const rootId of rootIds) {
        const root = await c.pub.readContract({ address: manager, abi, functionName: 'rootOf', args: [BigInt(rootId)] }) as { challengeDeadline: bigint };
        deadline = Math.max(deadline, Number(root.challengeDeadline));
      }
      const file = path.join(config.stateDir, `epoch-${epochId}-confirm.safe.json`);
      writeFileSync(file, `${bigintJson({
        version: '1.0', chainId: String(c.chain.id), createdAt: 0,
        meta: { name: `Confirm the reward roots of epoch ${epochId}`, description: `The Safe confirms root(s) ${rootIds.join(', ')} after the challenge period ends at ${new Date(deadline * 1000).toISOString()} (unix ${deadline}). Check the published snapshot and engine output first.`, txBuilderVersion: '1.16.5', createdFromSafeAddress: c.at('safe'), createdFromOwnerAddress: '', checksum: '' },
        transactions: rootIds.map(rootId => ({ to: manager, value: '0', data: encodeFunctionData({ abi, functionName: 'confirm', args: [BigInt(rootId)] }), contractMethod: null, contractInputsValues: null })),
      })}\n`);
      return file;
    },
    load: async epochId => {
      try {
        return JSON.parse(readFileSync(recordFile(config.stateDir, epochId), 'utf8')) as EpochRecord;
      } catch {
        return null;
      }
    },
    save: async record => { writeFileSync(recordFile(config.stateDir, record.epochId), `${bigintJson(record)}\n`); },
    lastDone: async () => {
      const done = new Set<number>();
      for (const name of readdirSync(config.stateDir)) {
        const match = /^epoch-(\d+)\.json$/.exec(name);
        if (!match) continue;
        const record = JSON.parse(readFileSync(path.join(config.stateDir, name), 'utf8')) as EpochRecord;
        if (['published', 'paused', 'empty'].includes(record.status)) done.add(record.epochId);
      }
      let last = 0;
      while (done.has(last + 1)) last += 1;
      return last;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The claim proofs, written where the site reads them: the pol_leaves table (playpot/sql/platform_ledger.sql).

export async function publishLeavesToPostgres(databaseUrl: string, chainId: number, leaves: readonly Readonly<Record<string, unknown>>[]): Promise<void> {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    for (const leaf of leaves) {
      await pool.query(
        `insert into public.pol_leaves (chain_id, root_id, allocation_id, beneficiary, house_id, asset, raw_amount, tranche_id, proof, protocol_id, bucket)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (chain_id, root_id, tranche_id, allocation_id) do update set beneficiary = excluded.beneficiary, house_id = excluded.house_id, asset = excluded.asset,
           raw_amount = excluded.raw_amount, proof = excluded.proof, protocol_id = excluded.protocol_id, bucket = excluded.bucket`,
        [chainId, leaf.rootId, leaf.allocationId, String(leaf.beneficiary).toLowerCase(), leaf.houseId, String(leaf.asset).toLowerCase(), leaf.rawAmountAtoms, leaf.trancheId, JSON.stringify(leaf.proof), leaf.protocolId, leaf.bucket],
      );
    }
  } finally {
    await pool.end();
  }
}

/** A local rehearsal's stand-in for the database: the same rows, appended to a JSON file the site can read. */
export function publishLeavesToFile(file: string): (leaves: readonly Readonly<Record<string, unknown>>[]) => Promise<void> {
  return async leaves => {
    let existing: Record<string, unknown>[] = [];
    try { existing = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>[]; } catch { existing = []; }
    // One row per claim bit: an allocation split into tranches is a leaf per tranche under the same allocation id.
    const key = (leaf: Readonly<Record<string, unknown>>) => `${leaf.rootId}/${leaf.trancheId}/${leaf.allocationId}`;
    const merged = new Map(existing.map(leaf => [key(leaf), leaf]));
    for (const leaf of leaves) merged.set(key(leaf), leaf);
    writeFileSync(file, `${bigintJson([...merged.values()])}\n`);
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The indexer: one authenticated tick of the site's own route.

export async function indexerTick(url: string, secret: string): Promise<string> {
  const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${secret}` } });
  const body = await response.text();
  if (!response.ok) throw new Error(`the indexer answered ${response.status}: ${body.slice(0, 200)}`);
  return body.slice(0, 200);
}
