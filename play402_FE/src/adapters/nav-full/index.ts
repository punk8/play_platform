/**
 * The full NAV (K5-3).
 *
 * The simplified calculator ends with a caveat about itself: no haircut, no concentration limit, so `b` is an
 * upper bound. This is the rest — the price observation window, the corporate-action multiplier, the haircut,
 * concentration pierced by instrument, and deliverability — the list V0.4 page 30 gives the risk engine.
 *
 * It does **not** change `nav-calculator`. K3-4's vectors stay valid and its result stays what it was: a NAV
 * whose meaning changed under a snapshot already published would be worse than one that never improved.
 *
 * Pure. Same input, same output, on any machine.
 */
import { createHash } from 'node:crypto';

const SCALE = BigInt(10) ** BigInt(18);
const BPS = BigInt(10_000);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const ALGORITHM_VERSION = 'nav-full-v1';

export type RiskPolicy = Readonly<{
  /** A price observed for less than this many seconds is not usable. V0.4 page 29's floor is 30 days. */
  minObservationSeconds: number;
  /** One instrument may not count for more than this share of the book. */
  perUnderlyingBps: number;
  /** The deepest haircut a holding may carry. A deeper one is refused, never clamped. */
  maxHaircutBps: number;
}>;

export type FullHolding = Readonly<{
  asset: string;
  symbol: string;
  decimals: number;
  /** The raw token count, recorded as it is held. */
  amount: string;
  priceScaled: string;
  priceSource: string;
  priceAt: number;
  /** When this price source began being observed. */
  observedSince: number;
  /** The instrument the exposure is to. Two holdings of one instrument share one limit. */
  underlying: string;
  /** A corporate action's multiplier at 1e18; `1e18` is 1x. Recorded whether or not it is applied. */
  multiplierScaled: string;
  /** Whether `priceScaled` already contains the multiplier. If it does, it is not applied again. */
  priceIncludesMultiplier: boolean;
  /** The illiquidity and risk discount on this holding, in basis points. */
  haircutBps: number;
  /** Whether the asset can actually be delivered to a recipient right now. */
  deliverable: boolean;
  /**
   * Whether this holding is subject to the concentration limit. V0.4 page 23's limit is on **Stock Token LP**
   * exposure as a share of the Treasury, not on every line in it: applying it to the settlement currency
   * would cut a book held entirely in cash by whatever the cap is not, which is not a risk limit, it is a
   * arithmetic accident. Cash and the base currency carry `false`; risk assets carry `true`.
   */
  concentrationLimited: boolean;
}>;

export type FullLiability = Readonly<{
  label: string;
  asset: string;
  decimals: number;
  amount: string;
  priceScaled: string;
}>;

export type FullNAVInput = Readonly<{
  chainId: number;
  epochId: number;
  fromBlock: number;
  toBlock: number;
  /** The moment the snapshot is taken; observation windows are measured back from here. */
  asOf: number;
  policy: RiskPolicy;
  excluded: Readonly<{ pot: string; play: string }>;
  completeSupply: string;
  holdings: readonly FullHolding[];
  liabilities: readonly FullLiability[];
}>;

export type NAVLine = Readonly<{
  asset: string;
  symbol: string;
  underlying: string;
  concentrationLimited: boolean;
  rawAmount: string;
  multiplierScaled: string;
  multiplierApplied: boolean;
  effectiveAmount: string;
  grossValue: string;
  haircutBps: number;
  haircutValue: string;
  countedValue: string;
}>;

export type ExcludedLine = Readonly<{
  asset: string;
  symbol: string;
  grossValue: string;
  reason: 'observation-window' | 'undeliverable';
  detail: string;
}>;

export type ConcentrationCut = Readonly<{
  underlying: string;
  held: string;
  cap: string;
  cut: string;
}>;

export type FullNAVResult = Readonly<{
  chainId: number;
  epochId: number;
  fromBlock: number;
  toBlock: number;
  asOf: number;
  algorithmVersion: string;
  grossAssets: string;
  excludedValue: string;
  haircutValue: string;
  concentrationCut: string;
  externalAssets: string;
  externalLiabilities: string;
  netAssets: string;
  completeSupply: string;
  backingPerPot: string;
  lines: readonly NAVLine[];
  excludedLines: readonly ExcludedLine[];
  concentration: readonly ConcentrationCut[];
  inputsHash: string;
  caveats: readonly string[];
}>;

export const CAVEATS = Object.freeze([
  'Prices, haircuts and observation windows are inputs to this calculation, not observations made by it. Judging how illiquid an asset is is not an arithmetic question and this does not pretend otherwise.',
  'The concentration cap is measured on the book after exclusions and haircuts and before any cut, so cutting one instrument never raises the allowance of the next.',
  'A liability is never haircut. What is owed is owed in full, whatever the asset behind it is worth.',
  'The concentration limit applies only to holdings marked as risk exposure. The cap is a share of the whole counted book, as the source states it, but cash is not an instrument anyone is concentrated in.',
]);

export class FullNAVError extends Error {
  constructor(public readonly code:
    | 'INVALID_INPUT' | 'INVALID_ADDRESS' | 'INVALID_POLICY' | 'EXCLUDED_ASSET'
    | 'HAIRCUT_TOO_DEEP' | 'NO_SUPPLY' | 'INSOLVENT') {
    super('The full NAV input is invalid.');
    this.name = 'FullNAVError';
  }
}

function fail(code: ConstructorParameters<typeof FullNAVError>[0]): never {
  throw new FullNAVError(code);
}

function amountOf(value: string): bigint {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) fail('INVALID_INPUT');
  return BigInt(value);
}

function addressOf(value: string): string {
  if (!ADDRESS.test(value)) fail('INVALID_ADDRESS');
  return value.toLowerCase();
}

function decimalsOf(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0 || value > 36) fail('INVALID_INPUT');
  return BigInt(10) ** BigInt(value);
}

function bpsOf(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) fail('INVALID_INPUT');
  return BigInt(value);
}

/** One line's accounting value at 1e18: `amount x price / 10^decimals`. */
export function valueOf(amount: bigint, priceScaled: string, decimals: number): bigint {
  return (amount * amountOf(priceScaled)) / decimalsOf(decimals);
}

/**
 * The quantity a holding actually represents. V0.4 page 17: the multiplier and the raw token count are
 * recorded separately, and the multiplier is applied **only** when the issuer's price does not already
 * contain it. Applying it on top of a price that has it would count the same corporate action twice.
 */
export function effectiveAmount(holding: FullHolding): bigint {
  const raw = amountOf(holding.amount);
  const multiplier = amountOf(holding.multiplierScaled);
  if (multiplier === BigInt(0)) fail('INVALID_INPUT');
  return holding.priceIncludesMultiplier ? raw : (raw * multiplier) / SCALE;
}

function checkPolicy(policy: RiskPolicy): void {
  if (typeof policy !== 'object' || policy === null) fail('INVALID_POLICY');
  if (!Number.isSafeInteger(policy.minObservationSeconds) || policy.minObservationSeconds <= 0) fail('INVALID_POLICY');
  if (!Number.isSafeInteger(policy.perUnderlyingBps) || policy.perUnderlyingBps <= 0 || policy.perUnderlyingBps > 10_000) fail('INVALID_POLICY');
  if (!Number.isSafeInteger(policy.maxHaircutBps) || policy.maxHaircutBps < 0 || policy.maxHaircutBps >= 10_000) fail('INVALID_POLICY');
}

export function computeFullNAV(input: FullNAVInput): FullNAVResult {
  if (typeof input !== 'object' || input === null) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.fromBlock) || !Number.isSafeInteger(input.toBlock)) fail('INVALID_INPUT');
  if (input.toBlock <= input.fromBlock) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.asOf) || input.asOf <= 0) fail('INVALID_INPUT');
  checkPolicy(input.policy);

  const pot = addressOf(input.excluded.pot);
  const play = addressOf(input.excluded.play);
  const isExcluded = (asset: string) => asset === pot || asset === play;
  const completeSupply = amountOf(input.completeSupply);
  if (completeSupply === BigInt(0)) fail('NO_SUPPLY');

  const lines: NAVLine[] = [];
  const excludedLines: ExcludedLine[] = [];
  const byUnderlying = new Map<string, bigint>();
  let grossAssets = BigInt(0);
  let excludedValue = BigInt(0);
  let haircutValue = BigInt(0);
  let counted = BigInt(0);

  for (const holding of input.holdings) {
    const asset = addressOf(holding.asset);
    // Not filtered out — refused. Counting the token as its own backing is the one mistake this must not make.
    if (isExcluded(asset)) fail('EXCLUDED_ASSET');
    if (typeof holding.underlying !== 'string' || holding.underlying.length === 0) fail('INVALID_INPUT');
    if (!Number.isSafeInteger(holding.observedSince) || holding.observedSince <= 0) fail('INVALID_INPUT');
    const haircutBps = bpsOf(holding.haircutBps);
    // Refused, not clamped: clamping turns a bad input into a plausible number.
    if (haircutBps > BigInt(input.policy.maxHaircutBps)) fail('HAIRCUT_TOO_DEEP');

    const effective = effectiveAmount(holding);
    const gross = valueOf(effective, holding.priceScaled, holding.decimals);
    grossAssets += gross;

    const observed = input.asOf - holding.observedSince;
    if (observed < input.policy.minObservationSeconds) {
      excludedValue += gross;
      excludedLines.push(Object.freeze({
        asset,
        symbol: holding.symbol,
        grossValue: gross.toString(),
        reason: 'observation-window' as const,
        detail: `observed for ${observed}s, ${input.policy.minObservationSeconds}s required`,
      }));
      continue;
    }
    if (!holding.deliverable) {
      excludedValue += gross;
      excludedLines.push(Object.freeze({
        asset,
        symbol: holding.symbol,
        grossValue: gross.toString(),
        reason: 'undeliverable' as const,
        detail: 'the asset cannot be delivered to a recipient',
      }));
      continue;
    }

    const cut = (gross * haircutBps) / BPS;
    const after = gross - cut;
    haircutValue += cut;
    counted += after;
    if (holding.concentrationLimited) {
      byUnderlying.set(holding.underlying, (byUnderlying.get(holding.underlying) ?? BigInt(0)) + after);
    }
    lines.push(Object.freeze({
      asset,
      symbol: holding.symbol,
      underlying: holding.underlying,
      concentrationLimited: holding.concentrationLimited,
      rawAmount: holding.amount,
      multiplierScaled: holding.multiplierScaled,
      multiplierApplied: !holding.priceIncludesMultiplier,
      effectiveAmount: effective.toString(),
      grossValue: gross.toString(),
      haircutBps: holding.haircutBps,
      haircutValue: cut.toString(),
      countedValue: after.toString(),
    }));
  }

  // The cap is a share of the **whole** counted book — the source states the limit as a share of the
  // Treasury, not of the risk sleeve — and it is measured **before** any cut, so cutting one instrument
  // never raises the allowance of the next. A base that moved as it was spent would be circular.
  const base = counted;
  const cap = (base * BigInt(input.policy.perUnderlyingBps)) / BPS;
  const concentration: ConcentrationCut[] = [];
  let concentrationCut = BigInt(0);
  for (const [underlying, held] of [...byUnderlying.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (held <= cap) continue;
    const cut = held - cap;
    concentrationCut += cut;
    concentration.push(Object.freeze({
      underlying,
      held: held.toString(),
      cap: cap.toString(),
      cut: cut.toString(),
    }));
  }

  const externalAssets = counted - concentrationCut;

  let liabilities = BigInt(0);
  for (const item of input.liabilities) {
    const asset = addressOf(item.asset);
    // A `$POT` obligation is not an external liability: it is the token, already outside A entirely.
    if (isExcluded(asset)) fail('EXCLUDED_ASSET');
    // No haircut here, ever. What is owed is owed in full.
    liabilities += valueOf(amountOf(item.amount), item.priceScaled, item.decimals);
  }

  if (liabilities > externalAssets) fail('INSOLVENT');
  const netAssets = externalAssets - liabilities;

  return Object.freeze({
    chainId: input.chainId,
    epochId: input.epochId,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    asOf: input.asOf,
    algorithmVersion: ALGORITHM_VERSION,
    grossAssets: grossAssets.toString(),
    excludedValue: excludedValue.toString(),
    haircutValue: haircutValue.toString(),
    concentrationCut: concentrationCut.toString(),
    externalAssets: externalAssets.toString(),
    externalLiabilities: liabilities.toString(),
    netAssets: netAssets.toString(),
    completeSupply: completeSupply.toString(),
    backingPerPot: ((netAssets * SCALE) / completeSupply).toString(),
    lines: Object.freeze(lines),
    excludedLines: Object.freeze(excludedLines),
    concentration: Object.freeze(concentration),
    inputsHash: hashFullNAVInput(input),
    caveats: CAVEATS,
  });
}

/**
 * The hash that goes on chain beside the snapshot. It commits to every figure the calculation used — the
 * policy included, because a NAV computed under a different policy is a different NAV.
 */
export function hashFullNAVInput(input: FullNAVInput): string {
  const parts: string[] = [
    `algorithm:${ALGORITHM_VERSION}`,
    `chain:${input.chainId}`,
    `epoch:${input.epochId}`,
    `range:${input.fromBlock}-${input.toBlock}`,
    `asOf:${input.asOf}`,
    `policy:${input.policy.minObservationSeconds}/${input.policy.perUnderlyingBps}/${input.policy.maxHaircutBps}`,
    `excluded:${input.excluded.pot.toLowerCase()},${input.excluded.play.toLowerCase()}`,
    `supply:${input.completeSupply}`,
  ];
  for (const h of input.holdings) {
    parts.push([
      'holding', h.asset.toLowerCase(), h.symbol, h.decimals, h.amount, h.priceScaled, h.priceSource,
      h.priceAt, h.observedSince, h.underlying, h.multiplierScaled, h.priceIncludesMultiplier,
      h.haircutBps, h.deliverable, h.concentrationLimited,
    ].join(':'));
  }
  for (const l of input.liabilities) {
    parts.push(['liability', l.label, l.asset.toLowerCase(), l.decimals, l.amount, l.priceScaled].join(':'));
  }
  return `0x${createHash('sha256').update(parts.join('\n')).digest('hex')}`;
}

/** A plain-text report, so the evidence beside a snapshot reads the same way the calculation does. */
export function renderFullNAVReport(result: FullNAVResult): string {
  const rows: string[] = [
    `full NAV ${result.algorithmVersion} - chain ${result.chainId}, epoch ${result.epochId}, blocks ${result.fromBlock}-${result.toBlock}`,
    `gross assets        ${result.grossAssets}`,
    `- excluded          ${result.excludedValue}`,
    `- haircut           ${result.haircutValue}`,
    `- concentration     ${result.concentrationCut}`,
    `= external assets   ${result.externalAssets}`,
    `- liabilities       ${result.externalLiabilities}`,
    `= net assets        ${result.netAssets}`,
    `complete supply     ${result.completeSupply}`,
    `backing per POT     ${result.backingPerPot}`,
    '',
  ];
  for (const line of result.lines) {
    rows.push(`  ${line.symbol} (${line.underlying}) raw ${line.rawAmount} x${line.multiplierScaled}${line.multiplierApplied ? '' : ' (already in the price)'} -> ${line.countedValue}`);
  }
  for (const line of result.excludedLines) rows.push(`  excluded ${line.symbol}: ${line.reason}, ${line.detail}`);
  for (const cut of result.concentration) rows.push(`  concentration ${cut.underlying}: held ${cut.held}, cap ${cut.cap}, cut ${cut.cut}`);
  rows.push('', `inputs hash ${result.inputsHash}`);
  for (const caveat of result.caveats) rows.push(`- ${caveat}`);
  return `${rows.join('\n')}\n`;
}
