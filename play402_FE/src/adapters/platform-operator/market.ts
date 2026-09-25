/**
 * The operator's market jobs, as decisions over plain values: keep the POT oracle's long-window record current,
 * keep every open bond program's quote fresh, publish each buyback period's traded volume, and size each buyback.
 *
 * Pure: the chain reads and the transactions are `market-chain.ts`'s. Every decision says why it did what it did,
 * or why it did nothing, in one line, because an operator's log is read by people deciding whether to trust it.
 */
import { encodeAbiParameters, keccak256, type Hex } from 'viem';

const ONE = BigInt('1000000000000000000');
const BPS = BigInt(10_000);

// ---------------------------------------------------------------------------------------------------------------
// The oracle's checkpoints.

export type PokeRead = Readonly<{ poolExists: boolean; checkpoints: number; lastCheckpointAt: number | null; spacing: number; now: number }>;
export type PokeAction = Readonly<{ kind: 'poke'; reason: string } | { kind: 'none'; reason: string }>;

export function decidePoke(read: PokeRead): PokeAction {
  if (!read.poolExists) return { kind: 'none', reason: 'the POT pool does not exist yet; there is nothing to record' };
  if (read.checkpoints === 0 || read.lastCheckpointAt === null) return { kind: 'poke', reason: 'no checkpoint has been recorded yet' };
  const due = read.lastCheckpointAt + read.spacing;
  if (read.now < due) return { kind: 'none', reason: `the next checkpoint is due in ${due - read.now}s` };
  return { kind: 'poke', reason: `the last checkpoint is ${read.now - read.lastCheckpointAt}s old` };
}

// ---------------------------------------------------------------------------------------------------------------
// Bond quotes.

export type QuoteProgramRead = Readonly<{ programId: number; exists: boolean; closed: boolean; opensAt: number; closesAt: number; quoteExpiresAt: number }>;
export type QuoteAction = Readonly<{ kind: 'refresh'; programId: number; reason: string } | { kind: 'none'; reason: string }>;

/**
 * The open program whose quote runs out first, if it runs out within `refreshBeforeSeconds`. A program that opens
 * within `leadSeconds` counts as open, so its first quote is there when the window opens rather than a step later.
 */
export function decideQuote(programs: readonly QuoteProgramRead[], now: number, refreshBeforeSeconds: number, leadSeconds: number): QuoteAction {
  const live = programs.filter(p => p.exists && !p.closed && p.opensAt - leadSeconds <= now && now < p.closesAt);
  if (live.length === 0) return { kind: 'none', reason: 'no bond program is open' };
  const due = live.filter(p => p.quoteExpiresAt - now < refreshBeforeSeconds).sort((a, b) => a.quoteExpiresAt - b.quoteExpiresAt);
  if (due.length === 0) {
    const next = Math.min(...live.map(p => p.quoteExpiresAt));
    return { kind: 'none', reason: `every open program's quote is current; the first runs out in ${next - now}s` };
  }
  const p = due[0];
  return { kind: 'refresh', programId: p.programId, reason: p.quoteExpiresAt <= now ? `program ${p.programId} has no current quote` : `program ${p.programId}'s quote runs out in ${p.quoteExpiresAt - now}s` };
}

// ---------------------------------------------------------------------------------------------------------------
// Period volume.

/** One swap in the POT pool: the WETH leg, as an absolute amount. */
export type SwapRead = Readonly<{ blockNumber: number; txHash: Hex; logIndex: number; wethAmount: bigint; recipient: string; sender: string }>;

/**
 * A period's volume so far. It only ever grows: each block range is valued once, at the ETH price of the step that
 * read it, and added. Revaluing old swaps at a later price could make the figure fall, and the venue refuses a
 * figure that falls, because a figure that could fall could be lowered after a trade it allowed.
 */
export type VolumeState = Readonly<{
  periodId: number;
  pool: string;
  fromBlock: number;
  scannedTo: number;
  swaps: number;
  excluded: number;
  wethVolume: string;
  unitVolume: string;
  /** A running hash over every counted swap, so the published evidence names exactly which swaps were summed. */
  digest: Hex;
  reported: string;
  reportedAt: number | null;
}>;

export function emptyVolume(periodId: number, pool: string, fromBlock: number): VolumeState {
  return { periodId, pool: pool.toLowerCase(), fromBlock, scannedTo: fromBlock - 1, swaps: 0, excluded: 0, wethVolume: '0', unitVolume: '0', digest: `0x${'00'.repeat(32)}` as Hex, reported: '0', reportedAt: null };
}

/**
 * Adds the swaps of `(state.scannedTo, scannedTo]`. A swap paid to one of `ownAddresses` (the buyback executor) is
 * the protocol's own buying and is left out: counting it would let the protocol raise its own participation cap.
 */
export function accumulateVolume(state: VolumeState, swaps: readonly SwapRead[], scannedTo: number, unitPerWeth: bigint, ownAddresses: readonly string[]): VolumeState {
  if (scannedTo < state.scannedTo) throw new Error('a volume scan cannot go backwards');
  const own = new Set(ownAddresses.map(a => a.toLowerCase()));
  let digest = state.digest;
  let weth = BigInt(0);
  let counted = 0;
  let excluded = 0;
  for (const s of [...swaps].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)) {
    if (s.blockNumber <= state.scannedTo || s.blockNumber > scannedTo) throw new Error(`swap ${s.txHash}:${s.logIndex} is outside the range being added`);
    if (own.has(s.recipient.toLowerCase())) { excluded++; continue; }
    weth += s.wethAmount;
    counted++;
    digest = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }], [digest, s.txHash, BigInt(s.logIndex), s.wethAmount]));
  }
  return {
    ...state,
    scannedTo,
    swaps: state.swaps + counted,
    excluded: state.excluded + excluded,
    wethVolume: (BigInt(state.wethVolume) + weth).toString(),
    unitVolume: (BigInt(state.unitVolume) + (weth * unitPerWeth) / ONE).toString(),
    digest,
  };
}

/** The evidence hash a report carries: the period, the pool, the range, the totals and the digest of every swap. */
export function volumeEvidence(state: VolumeState): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'uint64' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }],
    [BigInt(state.periodId), state.pool as Hex, BigInt(state.fromBlock), BigInt(state.scannedTo), BigInt(state.wethVolume), BigInt(state.unitVolume), state.digest],
  ));
}

export type VolumeAction = Readonly<{ kind: 'report'; volume: string; reason: string } | { kind: 'none'; reason: string }>;

export function decideVolumeReport(state: VolumeState, now: number, minIntervalSeconds: number): VolumeAction {
  if (BigInt(state.unitVolume) <= BigInt(state.reported)) {
    return { kind: 'none', reason: `period ${state.periodId}: ${state.unitVolume} reported; nothing new has traded` };
  }
  if (state.reportedAt !== null && now - state.reportedAt < minIntervalSeconds) {
    return { kind: 'none', reason: `period ${state.periodId}: the next report is due in ${state.reportedAt + minIntervalSeconds - now}s` };
  }
  return { kind: 'report', volume: state.unitVolume, reason: `period ${state.periodId}: ${state.swaps} swaps (${state.excluded} of the protocol's own left out) since block ${state.fromBlock}` };
}

// ---------------------------------------------------------------------------------------------------------------
// Buybacks.

export const DESTINATIONS = ['Burn', 'RewardRestock', 'Liquidity', 'PartnerDelivery'] as const;
export type Destination = (typeof DESTINATIONS)[number];

/** One standing instruction: spend up to `maxSpendAtoms` per buy on `destination`, no more often than the interval. */
export type BuyRule = Readonly<{ destination: Destination; maxSpendAtoms: string; minIntervalSeconds: number; slippageBps: number }>;

export type BuybackRead = Readonly<{
  now: number;
  periodId: number;
  periodOpen: boolean;
  paused: boolean;
  remainingBuyback: bigint;
  remainingPartner: bigint;
  maxBatch: bigint;
  maxParticipationBps: number;
  spentOnVenue: bigint;
  cash: bigint;
  /** `$POT` atoms the month can still commit to rewards (V0.4 p20). A partner delivery is counted against it in the
   * purchase's own transaction, and a month without room refuses the whole purchase. */
  monthRoom: bigint;
  /** The venue's observation for this period, or why there is none (the venue refused to observe). */
  observation: Readonly<{ referencePrice: bigint; periodVolume: bigint }> | Readonly<{ refused: string }>;
  lastBuyAt: Readonly<Record<string, number>>;
}>;

export type BuybackAction = Readonly<
  | { kind: 'buy'; rule: number; destination: Destination; spend: bigint; minPotOut: bigint; reason: string }
  | { kind: 'none'; reason: string }
>;

/**
 * The first rule whose interval has passed, sized to the least of: its own cap, the executor's batch cap, the
 * period's remaining purse, the participation headroom the venue's volume leaves, and the cash the executor holds;
 * a partner delivery also by the month's reward room. The minimum accepted is the reference price less the rule's
 * slippage; the executor checks the realized price again.
 */
export function decideBuyback(read: BuybackRead, rules: readonly BuyRule[]): BuybackAction {
  if (rules.length === 0) return { kind: 'none', reason: 'no buyback rule is configured' };
  if (read.paused) return { kind: 'none', reason: 'buybacks are paused' };
  if (!read.periodOpen) return { kind: 'none', reason: `period ${read.periodId} is not open` };
  if ('refused' in read.observation) return { kind: 'none', reason: `the venue will not observe: ${read.observation.refused}` };
  const { referencePrice, periodVolume } = read.observation;
  if (referencePrice === BigInt(0)) return { kind: 'none', reason: 'the venue reports no price' };
  const capacity = (periodVolume * BigInt(read.maxParticipationBps)) / BPS;
  const headroom = capacity > read.spentOnVenue ? capacity - read.spentOnVenue : BigInt(0);
  const reasons: string[] = [];
  for (const [index, rule] of rules.entries()) {
    const last = read.lastBuyAt[String(index)] ?? 0;
    if (read.now < last + rule.minIntervalSeconds) { reasons.push(`rule ${index} waits ${last + rule.minIntervalSeconds - read.now}s`); continue; }
    const purse = rule.destination === 'PartnerDelivery' ? read.remainingPartner : read.remainingBuyback;
    const limits: [string, bigint][] = [
      ['its own cap', BigInt(rule.maxSpendAtoms)], ['the batch cap', read.maxBatch], ['the period purse', purse],
      ['the participation headroom', headroom], ['the executor’s cash', read.cash],
    ];
    // What the month's room pays for at the reference price less the rule's slippage, so a fill up to that much
    // better still fits. The executor accepts any better fill, and the chain step handles the refusal that follows.
    if (rule.destination === 'PartnerDelivery') {
      limits.push(['the month’s reward room', (read.monthRoom * referencePrice * (BPS - BigInt(rule.slippageBps))) / (ONE * BPS)]);
    }
    const [binding, spend] = limits.reduce((least, next) => (next[1] < least[1] ? next : least));
    if (spend === BigInt(0)) { reasons.push(`rule ${index}: ${binding} is exhausted`); continue; }
    const expected = (spend * ONE) / referencePrice;
    const minPotOut = (expected * (BPS - BigInt(rule.slippageBps))) / BPS;
    if (minPotOut === BigInt(0)) { reasons.push(`rule ${index}: ${spend} buys less than one atom`); continue; }
    return { kind: 'buy', rule: index, destination: rule.destination, spend, minPotOut, reason: `rule ${index}: ${spend} to ${rule.destination}, bound by ${binding}, at least ${minPotOut} POT atoms` };
  }
  return { kind: 'none', reason: reasons.join('; ') };
}
