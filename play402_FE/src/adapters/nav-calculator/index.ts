/**
 * NAV calculator (K3-4, simplified): the external backing behind one `$POT`.
 *
 *   A = Σ qualified external holdings + Σ non-excluded LP legs − Σ external liabilities
 *   b = A / S_complete,  with S_complete = totalSupply + committedNotMinted
 *
 * Pure: no clock, no network, no storage. The same input gives the same `b` and the same `inputsHash` on any
 * machine, which is what lets a third party rebuild the figure stage 5 will mint against.
 *
 * **The exclusions are refusals, not filters** (P3-NAV-CONTRACT section 1). If `A` counted `$POT`, the token
 * would back itself and issuing more would look like improving it. So a holding or a liability denominated in
 * `$POT` or `$PLAY` is an error here, not a zero — a policy that can be forgotten is not a policy. The single
 * place a `$POT` balance may legitimately appear is one leg of an LP position; that leg is dropped and named,
 * and a position whose legs are *both* excluded is refused.
 *
 * Simplified means two things, stated in the report as well as here: prices are an **input**, not an
 * observation, and there is **no haircut and no concentration limit**. Until K5-3 adds those, `b` should be
 * read as an upper bound on a conservative figure.
 */
import { encodeAbiParameters, keccak256, stringToHex, type Hex } from 'viem';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SCALE = BigInt('1000000000000000000');

export type Holding = Readonly<{
  asset: string;
  symbol: string;
  decimals: number;
  /** In the asset's smallest unit. */
  amount: string;
  /** The accounting-unit value of one whole unit of the asset, at 1e18. */
  priceScaled: string;
  priceSource: string;
  priceAt: number;
}>;

export type LpLeg = Readonly<{ asset: string; symbol: string; decimals: number; amount: string; priceScaled: string }>;

export type LpPosition = Readonly<{
  venue: string;
  tokenId: number;
  legs: readonly [LpLeg, LpLeg];
  priceSource: string;
  priceAt: number;
}>;

export type Liability = Readonly<{
  label: string;
  asset: string;
  decimals: number;
  amount: string;
  priceScaled: string;
}>;

export type NAVInput = Readonly<{
  chainId: number;
  epochId: number;
  fromBlock: number;
  toBlock: number;
  algorithmVersion: string;
  /** The two tokens that may never be counted as backing, by address. */
  excluded: Readonly<{ pot: string; play: string }>;
  /** `totalSupply + committedNotMinted`, in `$POT` atoms. */
  completeSupply: string;
  holdings: readonly Holding[];
  lpPositions: readonly LpPosition[];
  liabilities: readonly Liability[];
}>;

export type DroppedLeg = Readonly<{ venue: string; tokenId: number; asset: string; symbol: string; amount: string; reason: string }>;

export type NAVResult = Readonly<{
  chainId: number;
  epochId: number;
  fromBlock: number;
  toBlock: number;
  algorithmVersion: string;
  externalAssets: string;
  externalLiabilities: string;
  netAssets: string;
  completeSupply: string;
  /** `A × 1e18 / S_complete` — the same arithmetic `NAVRegistry` re-does on chain. */
  backingPerPot: string;
  lines: readonly Readonly<{ label: string; asset: string; symbol: string; value: string }>[];
  droppedLegs: readonly DroppedLeg[];
  inputsHash: string;
  caveats: readonly string[];
}>;

export const CAVEATS = Object.freeze([
  'Prices are an input to this calculation, not an observation made by it: each holding carries the source and time it was priced at, and a reader judges them.',
  'This is the simplified NAV. There is no haircut and no concentration limit, so a single illiquid asset counts at its stated price; read b as an upper bound on a conservative figure until K5-3 adds those.',
]);

export class NAVError extends Error {
  constructor(public readonly code:
    | 'INVALID_INPUT' | 'INVALID_ADDRESS' | 'EXCLUDED_ASSET' | 'EXCLUDED_POSITION' | 'NO_SUPPLY' | 'INSOLVENT') {
    super('The NAV input is invalid.');
    this.name = 'NAVError';
  }
}

function fail(code: ConstructorParameters<typeof NAVError>[0]): never {
  throw new NAVError(code);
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

/** One line's accounting value, at 1e18: `amount × price / 10^decimals`. */
export function valueOf(amount: string, priceScaled: string, decimals: number): bigint {
  return (amountOf(amount) * amountOf(priceScaled)) / decimalsOf(decimals);
}

/** Computes the backing behind one `$POT`, and says what it refused and what it dropped. */
export function computeNAV(input: NAVInput): NAVResult {
  if (typeof input !== 'object' || input === null) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(input.fromBlock) || !Number.isSafeInteger(input.toBlock)) fail('INVALID_INPUT');
  if (input.toBlock <= input.fromBlock) fail('INVALID_INPUT');
  if (typeof input.algorithmVersion !== 'string' || input.algorithmVersion.length === 0) fail('INVALID_INPUT');
  const pot = addressOf(input.excluded.pot);
  const play = addressOf(input.excluded.play);
  const isExcluded = (asset: string) => asset === pot || asset === play;
  const completeSupply = amountOf(input.completeSupply);
  if (completeSupply === BigInt(0)) fail('NO_SUPPLY');

  const lines: { label: string; asset: string; symbol: string; value: string }[] = [];
  const droppedLegs: DroppedLeg[] = [];
  let assets = BigInt(0);

  for (const holding of input.holdings) {
    const asset = addressOf(holding.asset);
    // Not filtered out — refused. Counting the token as its own backing is the one mistake this must not make.
    if (isExcluded(asset)) fail('EXCLUDED_ASSET');
    const value = valueOf(holding.amount, holding.priceScaled, holding.decimals);
    assets += value;
    lines.push({ label: 'holding', asset, symbol: holding.symbol, value: value.toString() });
  }

  for (const position of input.lpPositions) {
    if (!Array.isArray(position.legs) || position.legs.length !== 2) fail('INVALID_INPUT');
    const legs = position.legs.map(leg => ({ ...leg, asset: addressOf(leg.asset) }));
    if (legs.every(leg => isExcluded(leg.asset))) fail('EXCLUDED_POSITION');
    for (const leg of legs) {
      if (isExcluded(leg.asset)) {
        droppedLegs.push({
          venue: position.venue,
          tokenId: position.tokenId,
          asset: leg.asset,
          symbol: leg.symbol,
          amount: leg.amount,
          reason: leg.asset === pot ? 'the $POT leg of a pool is the token itself' : '$PLAY is not counted',
        });
        continue;
      }
      const value = valueOf(leg.amount, leg.priceScaled, leg.decimals);
      assets += value;
      lines.push({ label: `lp:${position.venue}#${position.tokenId}`, asset: leg.asset, symbol: leg.symbol, value: value.toString() });
    }
  }

  let liabilities = BigInt(0);
  for (const item of input.liabilities) {
    const asset = addressOf(item.asset);
    // A `$POT` obligation is not an external liability: it is the token, and it is already outside A entirely.
    if (isExcluded(asset)) fail('EXCLUDED_ASSET');
    const value = valueOf(item.amount, item.priceScaled, item.decimals);
    liabilities += value;
    lines.push({ label: `liability:${item.label}`, asset, symbol: item.label, value: `-${value.toString()}` });
  }

  if (liabilities > assets) fail('INSOLVENT');
  const netAssets = assets - liabilities;

  return Object.freeze({
    chainId: input.chainId,
    epochId: input.epochId,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    algorithmVersion: input.algorithmVersion,
    externalAssets: assets.toString(),
    externalLiabilities: liabilities.toString(),
    netAssets: netAssets.toString(),
    completeSupply: completeSupply.toString(),
    backingPerPot: ((netAssets * SCALE) / completeSupply).toString(),
    lines: Object.freeze(lines.map(line => Object.freeze(line))),
    droppedLegs: Object.freeze(droppedLegs.map(leg => Object.freeze(leg))),
    inputsHash: hashNAVInput(input),
    caveats: CAVEATS,
  });
}

/**
 * The hash that goes on chain beside the snapshot. It commits to every figure the calculation used, in a fixed
 * order, so the evidence file a reader holds can be checked against the one that was published.
 */
export function hashNAVInput(input: NAVInput): string {
  const parts: string[] = [
    `chain:${input.chainId}`,
    `epoch:${input.epochId}`,
    `range:${input.fromBlock}-${input.toBlock}`,
    `algorithm:${input.algorithmVersion}`,
    `excluded:${input.excluded.pot.toLowerCase()},${input.excluded.play.toLowerCase()}`,
    `supply:${input.completeSupply}`,
  ];
  for (const holding of input.holdings) {
    parts.push(`h:${holding.asset.toLowerCase()}:${holding.decimals}:${holding.amount}:${holding.priceScaled}:${holding.priceSource}:${holding.priceAt}`);
  }
  for (const position of input.lpPositions) {
    const legs = position.legs.map(leg => `${leg.asset.toLowerCase()}:${leg.decimals}:${leg.amount}:${leg.priceScaled}`).join('|');
    parts.push(`p:${position.venue}:${position.tokenId}:${legs}:${position.priceSource}:${position.priceAt}`);
  }
  for (const item of input.liabilities) {
    parts.push(`l:${item.label}:${item.asset.toLowerCase()}:${item.decimals}:${item.amount}:${item.priceScaled}`);
  }
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }], [keccak256(stringToHex(parts.join('\n'))) as Hex]));
}

/** The evidence a reader recomputes from: every line, every dropped leg, the arithmetic and the caveats. */
export function renderNAVReport(result: NAVResult): string {
  const scaled = (value: string) => {
    const negative = value.startsWith('-');
    const raw = BigInt(negative ? value.slice(1) : value);
    const whole = raw / SCALE;
    const fraction = (raw % SCALE).toString().padStart(18, '0').slice(0, 6);
    return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
  };
  const out: string[] = [];
  out.push('# NAV snapshot (simplified)', '');
  out.push(`Chain ${result.chainId}, epoch ${result.epochId}, blocks ${result.fromBlock}–${result.toBlock}. Algorithm \`${result.algorithmVersion}\`.`, '');
  out.push('| Line | Asset | Value |', '| --- | --- | --- |');
  for (const line of result.lines) out.push(`| ${line.label} | ${line.symbol} (\`${line.asset}\`) | ${scaled(line.value)} |`);
  out.push('');
  out.push('| | |', '| --- | --- |');
  out.push(`| External assets | ${scaled(result.externalAssets)} |`);
  out.push(`| External liabilities | ${scaled(result.externalLiabilities)} |`);
  out.push(`| **A (net)** | **${scaled(result.netAssets)}** |`);
  out.push(`| S_complete | ${scaled(result.completeSupply)} POT |`);
  out.push(`| **b = A / S_complete** | **${scaled(result.backingPerPot)}** per POT |`);
  out.push('');
  if (result.droppedLegs.length > 0) {
    out.push('## Legs dropped, and why', '', '| Position | Asset | Amount | Why |', '| --- | --- | --- | --- |');
    for (const leg of result.droppedLegs) {
      out.push(`| ${leg.venue}#${leg.tokenId} | ${leg.symbol} (\`${leg.asset}\`) | ${leg.amount} | ${leg.reason} |`);
    }
    out.push('');
  }
  out.push('## Read this with', '');
  for (const caveat of result.caveats) out.push(`- ${caveat}`);
  out.push('', `Inputs hash: \`${result.inputsHash}\` — the figure recorded on chain beside this snapshot.`, '');
  return `${out.join('\n')}\n`;
}
