/**
 * Platform replay (K3-6): rebuild every `positionId`, `allocationId`, distribution root and `budgetId` from the
 * chain's own events, then ask the contracts what they say now and report every disagreement.
 *
 * This is the recovery tool the operations manual leans on. An operator that has lost its database, or that
 * suspects one, does not need the database to find out what happened: the events are the record, and the
 * contracts are the authority. Everything here is **read-only** — it holds no key, sends nothing, and writes
 * nothing but its own report.
 *
 * A disagreement is not proof of a bug in either side. It is a fact that has to be explained before anything is
 * confirmed, which is exactly what the manual asks an operator to do with it.
 */
import { createPublicClient, defineChain, http, parseAbiItem, type Abi, type Address, type Chain, type Hex } from 'viem';

const SEAT_EVENTS = {
  created: parseAbiItem('event PositionCreated(uint256 indexed positionId, uint256 indexed houseId, uint256 seats, uint256 principal, uint64 activateAt)'),
  activated: parseAbiItem('event PositionActivated(uint256 indexed positionId, uint64 activatedAt, uint64 minLockEnd)'),
  exitRequested: parseAbiItem('event ExitRequested(uint256 indexed positionId, uint256 seats, uint64 exitReadyAt)'),
  withdrawn: parseAbiItem('event PrincipalWithdrawn(uint256 indexed positionId, address indexed to, uint256 seats, uint256 amount)'),
} as const;
const SALE_EVENTS = {
  subscribed: parseAbiItem('event Subscribed(uint256 indexed allocationId, address indexed subscriber, uint256 seats, uint256 paid)'),
  claimed: parseAbiItem('event Claimed(uint256 indexed allocationId, address indexed subscriber, uint256 indexed positionId, uint256 houseId)'),
  refunded: parseAbiItem('event Refunded(uint256 indexed allocationId, address indexed subscriber, uint256 amount)'),
} as const;
const DISTRIBUTION_EVENTS = {
  proposed: parseAbiItem('event DistributionProposed(uint256 indexed rootId, uint64 indexed epochId, bytes32 merkleRoot, uint256 leafCount, address proposer)'),
  line: parseAbiItem('event DistributionLine(uint256 indexed rootId, address indexed asset, uint256 declaredTotal, uint256 leafTotal, uint256 remainder)'),
  funded: parseAbiItem('event DistributionFunded(uint256 indexed rootId, uint64 reviewDeadline)'),
  confirmed: parseAbiItem('event DistributionConfirmed(uint256 indexed rootId, uint64 confirmedAt)'),
  voided: parseAbiItem('event DistributionVoided(uint256 indexed rootId, address indexed by)'),
  claim: parseAbiItem('event DistributionClaimed(uint256 indexed rootId, uint256 indexed allocationId, address indexed beneficiary, address recipient, address asset, uint256 trancheId, uint256 amount)'),
} as const;
const GROWTH_EVENTS = {
  opened: parseAbiItem('event RoundOpened(uint256 indexed roundId, address indexed asset, uint256 budget, uint64 weightEpochId, bytes32 termsHash)'),
  project: parseAbiItem('event ProjectListed(uint256 indexed roundId, uint256 indexed projectId, address recipient, uint256 milestones)'),
  decided: parseAbiItem('event RoundDecided(uint256 indexed roundId, uint256 votesCast, uint256 awarded, uint256 retained)'),
  milestone: parseAbiItem('event MilestoneConfirmed(uint256 indexed roundId, uint256 indexed projectId, uint256 milestoneIndex, uint256 amount)'),
  stopped: parseAbiItem('event GrantStopped(uint256 indexed roundId, uint256 indexed projectId, uint256 returned)'),
} as const;

export type ReplayAddresses = Readonly<{
  seats?: string;
  sale?: string;
  distributions?: string;
  distributor?: string;
  growth?: string;
}>;

export type ReplayOptions = Readonly<{
  rpcUrl: string;
  chainId: number;
  addresses: ReplayAddresses;
  fromBlock: number;
  toBlock?: number;
  /** Public RPCs cap a log range; card 17 found ~18,000 works on Robinhood testnet and state prunes at ~10,000. */
  maxBlocks?: number;
  abis: Readonly<{ seats?: Abi; sale?: Abi; distributions?: Abi; distributor?: Abi; growth?: Abi }>;
  log?: (line: string) => void;
}>;

export type ReplayRecord = Readonly<{
  kind: 'position' | 'allocation' | 'distribution' | 'budget';
  id: string;
  fromEvents: Readonly<Record<string, string>>;
  fromChain: Readonly<Record<string, string>>;
  agrees: boolean;
  differences: readonly string[];
}>;

export type ReplayReport = Readonly<{
  chainId: number;
  fromBlock: number;
  toBlock: number;
  counts: Readonly<Record<ReplayRecord['kind'], number>>;
  records: readonly ReplayRecord[];
  disagreements: readonly ReplayRecord[];
  status: 'agrees' | 'disagrees';
}>;

function compare(kind: ReplayRecord['kind'], id: string, fromEvents: Record<string, string>, fromChain: Record<string, string>): ReplayRecord {
  const differences: string[] = [];
  for (const key of Object.keys(fromEvents)) {
    if (fromChain[key] !== undefined && fromChain[key] !== fromEvents[key]) {
      differences.push(`${key}: events say ${fromEvents[key]}, the chain says ${fromChain[key]}`);
    }
  }
  return Object.freeze({ kind, id, fromEvents: Object.freeze(fromEvents), fromChain: Object.freeze(fromChain), agrees: differences.length === 0, differences: Object.freeze(differences) });
}

/** Rebuilds every identifier from the events and checks it against what the contracts say now. */
export async function replayPlatformState(options: ReplayOptions): Promise<ReplayReport> {
  const say = options.log ?? (() => undefined);
  const chain: Chain = defineChain({
    id: options.chainId,
    name: `chain ${options.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [options.rpcUrl] } },
  });
  const pub = createPublicClient({ chain, transport: http(options.rpcUrl, { retryCount: 3, retryDelay: 1000, timeout: 30_000 }) });
  // viem caches getBlockNumber for its polling interval; a stale head would cut a receipt's block out of a range.
  const head = Number(await pub.getBlockNumber({ cacheTime: 0 }));
  const toBlock = options.toBlock ?? head;
  const step = options.maxBlocks ?? 10_000;

  async function logsOf(address: string | undefined, event: ReturnType<typeof parseAbiItem>) {
    if (!address) return [];
    const out: { args: Record<string, unknown>; blockNumber: bigint }[] = [];
    for (let from = options.fromBlock; from <= toBlock; from += step) {
      const until = Math.min(from + step - 1, toBlock);
      const found = await pub.getLogs({ address: address as Address, event: event as never, fromBlock: BigInt(from), toBlock: BigInt(until) }) as unknown as readonly { args?: Record<string, unknown>; blockNumber?: bigint }[];
      for (const entry of found) out.push({ args: entry.args ?? {}, blockNumber: entry.blockNumber ?? BigInt(0) });
    }
    return out;
  }
  const read = <T,>(address: string, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address: address as Address, abi, functionName, args }) as Promise<T>;

  const records: ReplayRecord[] = [];
  const counts = { position: 0, allocation: 0, distribution: 0, budget: 0 };

  // ---- positionId ----
  if (options.addresses.seats && options.abis.seats) {
    const created = await logsOf(options.addresses.seats, SEAT_EVENTS.created);
    const activated = await logsOf(options.addresses.seats, SEAT_EVENTS.activated);
    const exits = await logsOf(options.addresses.seats, SEAT_EVENTS.exitRequested);
    const withdrawals = await logsOf(options.addresses.seats, SEAT_EVENTS.withdrawn);
    say(`positions: ${created.length} created, ${activated.length} activated, ${exits.length} exits, ${withdrawals.length} withdrawals`);
    for (const entry of created) {
      const id = String(entry.args.positionId);
      const seats = BigInt(String(entry.args.seats));
      const withdrawnSeats = withdrawals.filter(item => String(item.args.positionId) === id)
        .reduce((sum, item) => sum + BigInt(String(item.args.seats)), BigInt(0));
      const wasActivated = activated.some(item => String(item.args.positionId) === id);
      const fromEvents = {
        houseId: String(entry.args.houseId),
        seats: seats.toString(),
        unwithdrawnSeats: (seats - withdrawnSeats).toString(),
        activated: String(wasActivated),
      };
      const position = await read<{ houseId: bigint; seats: bigint; unwithdrawnSeats: bigint; principal: bigint; activatedAt: bigint }>(
        options.addresses.seats, options.abis.seats, 'positionOf', [BigInt(id)],
      );
      records.push(compare('position', id, fromEvents, {
        houseId: position.houseId.toString(),
        seats: position.seats.toString(),
        unwithdrawnSeats: position.unwithdrawnSeats.toString(),
        activated: String(position.activatedAt > BigInt(0)),
      }));
      counts.position += 1;
    }
  }

  // ---- allocationId (the founding sale) ----
  if (options.addresses.sale && options.abis.sale) {
    const subscribed = await logsOf(options.addresses.sale, SALE_EVENTS.subscribed);
    const claimed = await logsOf(options.addresses.sale, SALE_EVENTS.claimed);
    const refunded = await logsOf(options.addresses.sale, SALE_EVENTS.refunded);
    say(`sale allocations: ${subscribed.length} subscribed, ${claimed.length} claimed, ${refunded.length} refunded`);
    for (const entry of subscribed) {
      const id = String(entry.args.allocationId);
      const fromEvents = {
        subscriber: String(entry.args.subscriber).toLowerCase(),
        seats: String(entry.args.seats),
        paid: String(entry.args.paid),
        claimed: String(claimed.some(item => String(item.args.allocationId) === id)),
        refunded: String(refunded.some(item => String(item.args.allocationId) === id)),
      };
      const allocation = await read<{ subscriber: Address; seats: bigint; paid: bigint; claimed: boolean; refunded: boolean }>(
        options.addresses.sale, options.abis.sale, 'allocationOf', [BigInt(id)],
      );
      records.push(compare('allocation', id, fromEvents, {
        subscriber: allocation.subscriber.toLowerCase(),
        seats: allocation.seats.toString(),
        paid: allocation.paid.toString(),
        claimed: String(allocation.claimed),
        refunded: String(allocation.refunded),
      }));
      counts.allocation += 1;
    }
  }

  // ---- distribution roots and their per-asset lines ----
  if (options.addresses.distributions && options.abis.distributions && options.addresses.distributor && options.abis.distributor) {
    const proposed = await logsOf(options.addresses.distributions, DISTRIBUTION_EVENTS.proposed);
    const lines = await logsOf(options.addresses.distributions, DISTRIBUTION_EVENTS.line);
    const funded = await logsOf(options.addresses.distributions, DISTRIBUTION_EVENTS.funded);
    const confirmed = await logsOf(options.addresses.distributions, DISTRIBUTION_EVENTS.confirmed);
    const voided = await logsOf(options.addresses.distributions, DISTRIBUTION_EVENTS.voided);
    const claims = await logsOf(options.addresses.distributor, DISTRIBUTION_EVENTS.claim);
    say(`distributions: ${proposed.length} roots, ${lines.length} lines, ${claims.length} claims`);
    for (const entry of proposed) {
      const id = String(entry.args.rootId);
      const isVoided = voided.some(item => String(item.args.rootId) === id);
      const isConfirmed = confirmed.some(item => String(item.args.rootId) === id);
      const isFunded = funded.some(item => String(item.args.rootId) === id);
      const state = isVoided ? 'voided' : isConfirmed ? 'confirmed' : isFunded ? 'funded' : 'proposed';
      const root = await read<{ merkleRoot: Hex; leafCount: bigint; status: number }>(
        options.addresses.distributions, options.abis.distributions, 'rootOf', [BigInt(id)],
      );
      const STATES = ['none', 'proposed', 'funded', 'confirmed', 'voided'];
      records.push(compare('distribution', id, {
        merkleRoot: String(entry.args.merkleRoot),
        leafCount: String(entry.args.leafCount),
        state,
      }, {
        merkleRoot: root.merkleRoot,
        leafCount: root.leafCount.toString(),
        state: STATES[root.status] ?? 'none',
      }));
      counts.distribution += 1;
      // Each asset line is its own record: the remainder is a figure of its own and is checked as one.
      for (const line of lines.filter(item => String(item.args.rootId) === id)) {
        const asset = String(line.args.asset).toLowerCase();
        const claimedFromEvents = claims
          .filter(item => String(item.args.rootId) === id && String(item.args.asset).toLowerCase() === asset)
          .reduce((sum, item) => sum + BigInt(String(item.args.amount)), BigInt(0));
        const expectedFunded = isVoided || !isFunded ? BigInt(0) : BigInt(String(line.args.leafTotal));
        const [onChainFunded, onChainClaimed] = await Promise.all([
          read<bigint>(options.addresses.distributor, options.abis.distributor, 'funded', [BigInt(id), asset]),
          read<bigint>(options.addresses.distributor, options.abis.distributor, 'claimed', [BigInt(id), asset]),
        ]);
        records.push(compare('distribution', `${id}:${asset}`, {
          declaredTotal: String(line.args.declaredTotal),
          remainderPlusLeaves: (BigInt(String(line.args.leafTotal)) + BigInt(String(line.args.remainder))).toString(),
          funded: expectedFunded.toString(),
          claimed: claimedFromEvents.toString(),
        }, {
          declaredTotal: String(line.args.declaredTotal),
          remainderPlusLeaves: String(line.args.declaredTotal),
          funded: onChainFunded.toString(),
          claimed: onChainClaimed.toString(),
        }));
      }
    }
  }

  // ---- budgetId: a growth round's projects ----
  if (options.addresses.growth && options.abis.growth) {
    const opened = await logsOf(options.addresses.growth, GROWTH_EVENTS.opened);
    const projects = await logsOf(options.addresses.growth, GROWTH_EVENTS.project);
    const milestones = await logsOf(options.addresses.growth, GROWTH_EVENTS.milestone);
    const stopped = await logsOf(options.addresses.growth, GROWTH_EVENTS.stopped);
    say(`growth: ${opened.length} rounds, ${projects.length} projects, ${milestones.length} milestones paid`);
    for (const entry of projects) {
      const roundId = String(entry.args.roundId);
      const projectId = String(entry.args.projectId);
      const id = `${roundId}:${projectId}`;
      const released = milestones
        .filter(item => String(item.args.roundId) === roundId && String(item.args.projectId) === projectId)
        .reduce((sum, item) => sum + BigInt(String(item.args.amount)), BigInt(0));
      const wasStopped = stopped.some(item => String(item.args.roundId) === roundId && String(item.args.projectId) === projectId);
      const project = await read<{ recipient: Address; award: bigint; released: bigint; cancelled: boolean }>(
        options.addresses.growth, options.abis.growth, 'projectOf', [BigInt(roundId), BigInt(projectId)],
      );
      records.push(compare('budget', id, {
        recipient: String(entry.args.recipient).toLowerCase(),
        released: released.toString(),
        cancelled: String(wasStopped),
      }, {
        recipient: project.recipient.toLowerCase(),
        released: project.released.toString(),
        cancelled: String(project.cancelled),
      }));
      counts.budget += 1;
    }
  }

  const disagreements = records.filter(record => !record.agrees);
  return Object.freeze({
    chainId: options.chainId,
    fromBlock: options.fromBlock,
    toBlock,
    counts: Object.freeze(counts),
    records: Object.freeze(records),
    disagreements: Object.freeze(disagreements),
    status: disagreements.length === 0 ? 'agrees' : 'disagrees',
  });
}

/** A report an operator can paste into an incident note. */
export function renderReplayReport(report: ReplayReport): string {
  const out: string[] = [];
  out.push('# Platform replay', '');
  out.push(`Chain ${report.chainId}, blocks ${report.fromBlock}–${report.toBlock}. Status: **${report.status}**.`, '');
  out.push('| Kind | Rebuilt |', '| --- | --- |');
  for (const [kind, count] of Object.entries(report.counts)) out.push(`| ${kind} | ${count} |`);
  out.push('', `${report.records.length} records checked; ${report.disagreements.length} disagree.`, '');
  if (report.disagreements.length > 0) {
    out.push('## Disagreements', '');
    out.push('A disagreement is a fact to explain before anything is confirmed, not proof of a bug on either side.', '');
    for (const record of report.disagreements) {
      out.push(`### ${record.kind} ${record.id}`, '');
      for (const line of record.differences) out.push(`- ${line}`);
      out.push('');
    }
  }
  return `${out.join('\n')}\n`;
}
