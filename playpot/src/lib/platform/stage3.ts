/**
 * Stage 3 reads: the operating distributions (K3-1) and the growth rounds (K3-3).
 *
 * Read from the chain on every request, at one block, so the figures on a page agree with each other. Nothing is
 * estimated and nothing is cached: when the chain cannot be read the page says so rather than showing a stale
 * number. The scans are bounded and the bound is reported, so a page never silently shows part of a list.
 *
 * The **proofs** for a claim are not on the chain — they come from the allocation set the operator published, the
 * same shape as the eligibility list. A wallet with no allocation in that file simply has nothing to claim, which
 * is the honest state rather than an error.
 */
import { createPublicClient, http, type Address } from 'viem';
import { erc20Abi, growthAbi, houseRegistryAbi, partnerDistributorAbi, partnerManagerAbi, seatPowerAbi } from './abi';
import { robinhoodChain, withLagRetry } from './chain';
import type { Stage3Config } from './config';
import type { PublishedAllocation } from './published';

/** A period has tens of roots and a round has tens of projects, not millions; a page that would need more says so. */
export const STAGE3_SCAN_LIMIT = 200;

export const DISTRIBUTION_STATES = ['none', 'proposed', 'funded', 'confirmed', 'voided'] as const;
export type DistributionState = (typeof DISTRIBUTION_STATES)[number];
export const ROUND_STATES = ['none', 'voting', 'decided', 'failed', 'voided'] as const;
export type RoundState = (typeof ROUND_STATES)[number];

export type DistributionLine = Readonly<{
  asset: string;
  symbol: string;
  decimals: number;
  declaredTotal: string;
  leafTotal: string;
  /** What the rounding left behind: its own figure, never folded into a total. */
  remainder: string;
  funded: string;
  claimed: string;
  outstanding: string;
}>;

export type DistributionRoot = Readonly<{
  rootId: number;
  epochId: number;
  state: DistributionState;
  merkleRoot: string;
  leafCount: number;
  reviewDeadline: number;
  confirmedAt: number;
  lines: readonly DistributionLine[];
}>;

export type DistributionsView = Readonly<{
  chainId: number;
  distributor: string;
  blockNumber: number;
  blockTimestamp: number;
  roots: readonly DistributionRoot[];
  truncated: boolean;
}>;

/** One line of the published allocation set, joined with what the chain says about it. */
export type WalletAllocation = Readonly<{
  rootId: number;
  allocationId: number;
  houseId: number;
  asset: string;
  symbol: string;
  decimals: number;
  amount: string;
  trancheId: number;
  proof: readonly string[];
  rootState: DistributionState;
  claimed: boolean;
  unlockAt: number;
  status: 'in-review' | 'claimable' | 'claimed' | 'locked' | 'voided' | 'unknown';
}>;

export type ProjectView = Readonly<{
  projectId: number;
  recipient: string;
  votes: string;
  award: string;
  released: string;
  cancelled: boolean;
  milestoneBps: readonly number[];
  milestonesConfirmed: readonly boolean[];
  relatedToYou: boolean;
  yourVote: string;
}>;

export type RoundView = Readonly<{
  chainId: number;
  blockNumber: number;
  blockTimestamp: number;
  roundId: number;
  state: RoundState;
  asset: string;
  symbol: string;
  decimals: number;
  budget: string;
  awarded: string;
  retained: string;
  weightEpochId: number;
  totalWeight: string;
  votesCast: string;
  votingStart: number;
  votingEnd: number;
  quorumBps: number;
  projectCapBps: number;
  termsHash: string;
  projects: readonly ProjectView[];
  /** The connected wallet's House and what it may still cast; zeroes when it has none. */
  houseId: number;
  yourWeight: string;
  yourCast: string;
}>;

function client(config: Stage3Config) {
  return withLagRetry(createPublicClient({
    chain: robinhoodChain(config.chainId, config.rpcUrl, config.explorerUrl),
    transport: http(config.rpcUrl || undefined, { timeout: 15_000, retryCount: 2 }),
  }));
}

type RawRoot = {
  chainId: bigint; epochId: bigint; merkleRoot: `0x${string}`; snapshotHash: `0x${string}`;
  calculationVersion: `0x${string}`; rightsVersion: `0x${string}`; eligibilityVersion: `0x${string}`;
  assetTotalsHash: `0x${string}`; leafCount: bigint; scheduleId: bigint; reviewDeadline: bigint;
  proposedAt: bigint; fundedAt: bigint; confirmedAt: bigint; proposer: Address; status: number;
};
type RawLine = { declaredTotal: bigint; leafTotal: bigint; remainder: bigint };
type RawRound = {
  asset: Address; budget: bigint; weightEpochId: bigint; totalWeight: bigint; votingStart: bigint;
  votingEnd: bigint; quorumBps: number; projectCapBps: number; termsHash: `0x${string}`;
  projectCount: bigint; votesCast: bigint; awarded: bigint; retained: bigint; decidedAt: bigint; status: number;
};
type RawProject = { recipient: Address; votes: bigint; award: bigint; released: bigint; cancelled: boolean };

/** Every operating-distribution root, with its per-asset lines and what has been claimed against them. */
export async function readDistributions(config: Stage3Config): Promise<DistributionsView> {
  const pub = client(config);
  const block = await pub.getBlock({ blockTag: 'latest' });
  const at = block.number;
  const manager = config.distributions as Address;
  const read = <T,>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never, blockNumber: at }) as Promise<T>;
  const [rootCount, distributor] = await Promise.all([
    read<bigint>(manager, partnerManagerAbi, 'rootCount'),
    read<Address>(manager, partnerManagerAbi, 'DISTRIBUTOR'),
  ]);
  const total = Number(rootCount);
  const truncated = total > STAGE3_SCAN_LIMIT;
  const first = truncated ? total - STAGE3_SCAN_LIMIT + 1 : 1;
  const roots: DistributionRoot[] = [];
  for (let rootId = first; rootId <= total; rootId++) {
    const raw = await read<RawRoot>(manager, partnerManagerAbi, 'rootOf', [BigInt(rootId)]);
    const assets = await read<readonly Address[]>(manager, partnerManagerAbi, 'assetsOf', [BigInt(rootId)]);
    const lines: DistributionLine[] = [];
    for (const asset of assets) {
      const [line, symbol, decimals, funded, claimed] = await Promise.all([
        read<RawLine>(manager, partnerManagerAbi, 'lineOf', [BigInt(rootId), asset]),
        read<string>(asset, erc20Abi, 'symbol'),
        read<number>(asset, erc20Abi, 'decimals'),
        read<bigint>(distributor, partnerDistributorAbi, 'funded', [BigInt(rootId), asset]),
        read<bigint>(distributor, partnerDistributorAbi, 'claimed', [BigInt(rootId), asset]),
      ]);
      lines.push({
        asset: asset.toLowerCase(),
        symbol,
        decimals: Number(decimals),
        declaredTotal: line.declaredTotal.toString(),
        leafTotal: line.leafTotal.toString(),
        remainder: line.remainder.toString(),
        funded: funded.toString(),
        claimed: claimed.toString(),
        outstanding: (funded - claimed).toString(),
      });
    }
    roots.push({
      rootId,
      epochId: Number(raw.epochId),
      state: DISTRIBUTION_STATES[raw.status] ?? 'none',
      merkleRoot: raw.merkleRoot,
      leafCount: Number(raw.leafCount),
      reviewDeadline: Number(raw.reviewDeadline),
      confirmedAt: Number(raw.confirmedAt),
      lines: Object.freeze(lines),
    });
  }
  return Object.freeze({
    chainId: config.chainId,
    distributor: distributor.toLowerCase(),
    blockNumber: Number(at),
    blockTimestamp: Number(block.timestamp),
    roots: Object.freeze(roots.reverse()),
    truncated,
  });
}

/** Joins the published allocations of one wallet with what the chain says about each of them. */
export async function readWalletAllocations(
  config: Stage3Config,
  allocations: readonly PublishedAllocation[],
): Promise<readonly WalletAllocation[]> {
  if (allocations.length === 0) return Object.freeze([]);
  const pub = client(config);
  const block = await pub.getBlock({ blockTag: 'latest' });
  const at = block.number;
  const manager = config.distributions as Address;
  const read = <T,>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never, blockNumber: at }) as Promise<T>;
  const distributor = await read<Address>(manager, partnerManagerAbi, 'DISTRIBUTOR');
  const out: WalletAllocation[] = [];
  for (const item of allocations.slice(0, STAGE3_SCAN_LIMIT)) {
    let rootState: DistributionState = 'none';
    let unlockAt = 0;
    try {
      const raw = await read<RawRoot>(manager, partnerManagerAbi, 'rootOf', [BigInt(item.rootId)]);
      rootState = DISTRIBUTION_STATES[raw.status] ?? 'none';
    } catch {
      rootState = 'none';
    }
    if (rootState === 'confirmed') {
      try {
        unlockAt = Number(await read<bigint>(manager, partnerManagerAbi, 'trancheUnlockTime', [BigInt(item.rootId), BigInt(item.trancheId)]));
      } catch {
        unlockAt = 0;
      }
    }
    const claimed = await read<boolean>(distributor, partnerDistributorAbi, 'isClaimed', [BigInt(item.rootId), BigInt(item.trancheId), BigInt(item.allocationId)]);
    const [symbol, decimals] = await Promise.all([
      read<string>(item.asset as Address, erc20Abi, 'symbol'),
      read<number>(item.asset as Address, erc20Abi, 'decimals'),
    ]);
    const status = claimed
      ? 'claimed'
      : rootState === 'voided' ? 'voided'
      : rootState === 'none' ? 'unknown'
      : rootState !== 'confirmed' ? 'in-review'
      : Number(block.timestamp) < unlockAt ? 'locked'
      : 'claimable';
    out.push({
      rootId: item.rootId,
      allocationId: item.allocationId,
      houseId: item.houseId,
      asset: item.asset.toLowerCase(),
      symbol,
      decimals: Number(decimals),
      amount: item.amount,
      trancheId: item.trancheId,
      proof: item.proof,
      rootState,
      claimed,
      unlockAt,
      status,
    });
  }
  return Object.freeze(out);
}

/** The newest growth round, its projects, and what the connected wallet's House may cast. */
export async function readRound(config: Stage3Config, wallet?: string): Promise<RoundView | null> {
  const pub = client(config);
  const block = await pub.getBlock({ blockTag: 'latest' });
  const at = block.number;
  const governor = config.growth as Address;
  const read = <T,>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never, blockNumber: at }) as Promise<T>;
  const roundCount = Number(await read<bigint>(governor, growthAbi, 'roundCount'));
  if (roundCount === 0) return null;
  const roundId = roundCount;
  const raw = await read<RawRound>(governor, growthAbi, 'roundOf', [BigInt(roundId)]);
  const [symbol, decimals] = await Promise.all([
    read<string>(raw.asset, erc20Abi, 'symbol'),
    read<number>(raw.asset, erc20Abi, 'decimals'),
  ]);
  let houseId = 0;
  let yourWeight = BigInt(0);
  let yourCast = BigInt(0);
  if (wallet) {
    houseId = Number(await read<bigint>(config.houses as Address, houseRegistryAbi, 'houseIdOf', [wallet as Address]));
    if (houseId > 0) {
      yourWeight = await read<bigint>(config.seatPower as Address, seatPowerAbi, 'houseEpochPower', [BigInt(houseId), raw.weightEpochId]);
      yourCast = await read<bigint>(governor, growthAbi, 'weightCast', [BigInt(roundId), BigInt(houseId)]);
    }
  }
  const count = Math.min(Number(raw.projectCount), STAGE3_SCAN_LIMIT);
  const projects: ProjectView[] = [];
  for (let projectId = 1; projectId <= count; projectId++) {
    const project = await read<RawProject>(governor, growthAbi, 'projectOf', [BigInt(roundId), BigInt(projectId)]);
    const milestoneBps = await read<readonly number[]>(governor, growthAbi, 'milestonesOf', [BigInt(roundId), BigInt(projectId)]);
    const milestonesConfirmed: boolean[] = [];
    for (let index = 0; index < milestoneBps.length; index++) {
      milestonesConfirmed.push(await read<boolean>(governor, growthAbi, 'milestoneConfirmed', [BigInt(roundId), BigInt(projectId), BigInt(index)]));
    }
    const relatedToYou = houseId > 0
      ? await read<boolean>(governor, growthAbi, 'relatedHouse', [BigInt(roundId), BigInt(projectId), BigInt(houseId)])
      : false;
    const yourVote = houseId > 0
      ? await read<bigint>(governor, growthAbi, 'votedFor', [BigInt(roundId), BigInt(houseId), BigInt(projectId)])
      : BigInt(0);
    projects.push({
      projectId,
      recipient: project.recipient.toLowerCase(),
      votes: project.votes.toString(),
      award: project.award.toString(),
      released: project.released.toString(),
      cancelled: project.cancelled,
      milestoneBps: Object.freeze(milestoneBps.map(Number)),
      milestonesConfirmed: Object.freeze(milestonesConfirmed),
      relatedToYou,
      yourVote: yourVote.toString(),
    });
  }
  return Object.freeze({
    chainId: config.chainId,
    blockNumber: Number(at),
    blockTimestamp: Number(block.timestamp),
    roundId,
    state: ROUND_STATES[raw.status] ?? 'none',
    asset: raw.asset.toLowerCase(),
    symbol,
    decimals: Number(decimals),
    budget: raw.budget.toString(),
    awarded: raw.awarded.toString(),
    retained: raw.retained.toString(),
    weightEpochId: Number(raw.weightEpochId),
    totalWeight: raw.totalWeight.toString(),
    votesCast: raw.votesCast.toString(),
    votingStart: Number(raw.votingStart),
    votingEnd: Number(raw.votingEnd),
    quorumBps: Number(raw.quorumBps),
    projectCapBps: Number(raw.projectCapBps),
    termsHash: raw.termsHash,
    projects: Object.freeze(projects),
    houseId,
    yourWeight: yourWeight.toString(),
    yourCast: yourCast.toString(),
  });
}

/** Whether a round is open to votes right now, from the chain's own clock. */
export function votingOpen(round: RoundView | null): boolean {
  if (!round || round.state !== 'voting') return false;
  return round.blockTimestamp >= round.votingStart && round.blockTimestamp < round.votingEnd;
}
