/**
 * The NAV publisher's decisions (K3-4): which closed epoch needs a snapshot, and the calculator input built from what
 * the chain held at that epoch's last block.
 *
 * Every holder, asset, price source and liability is configuration with no default: which balances count as the
 * platform's external assets is a policy decision (P3-NAV-CONTRACT sections 1 and 2), not something an operator
 * should infer. The calculator (`nav-calculator`) refuses `$POT` and `$PLAY` wherever they appear; the one place a
 * `$POT` balance may enter is the protocol pool's position, where its leg is dropped and named.
 *
 * Pure: `nav-chain.ts` reads and sends.
 */
import type { Holding, Liability, LpPosition, NAVInput } from '../nav-calculator/index';

/** How an asset is priced, in settlement atoms per whole unit: the settlement asset itself, WETH through the POT
 * oracle's Chainlink reading, or a named Chainlink dollar feed (with the settlement asset read as one dollar). */
export type NavPrice = 'unit' | 'weth' | Readonly<{ feed: string; decimals: number; maxAgeSeconds: number }>;
export type NavAssetConfig = Readonly<{ address: string; symbol: string; decimals: number; price: NavPrice }>;
export type NavLiabilityConfig = Readonly<{ label: string; asset: string; symbol: string; decimals: number; amount: string; price: NavPrice }>;

export type NavJobConfig = Readonly<{
  /** Written into the snapshot beside the figures; the calculation's published version. */
  algorithmVersion: string;
  /** Manifest keys (or addresses) whose balances of `assets` count. */
  holders: readonly string[];
  assets: readonly NavAssetConfig[];
  /** Count the protocol pool's position: its non-POT leg, at the pool's price at the epoch's last block. */
  includePol: boolean;
  /** Strategy adapters whose `positionValue` counts, in the settlement asset. */
  strategies: readonly string[];
  liabilities: readonly NavLiabilityConfig[];
  graceSeconds: number;
}>;

export class NavConfigError extends Error {}

export function checkNavConfig(input: unknown): NavJobConfig {
  const c = input as NavJobConfig;
  const fail = (what: string): never => { throw new NavConfigError(`jobs.nav: ${what}`); };
  if (!c || typeof c !== 'object') fail('must be an object');
  if (typeof c.algorithmVersion !== 'string' || c.algorithmVersion.length === 0 || c.algorithmVersion.length > 31) fail('algorithmVersion must be 1 to 31 characters (it is stored as bytes32)');
  if (!Array.isArray(c.holders) || c.holders.length === 0) fail('holders must name at least one holder');
  if (!Array.isArray(c.assets) || c.assets.length === 0) fail('assets must name at least one asset');
  const price = (p: NavPrice, where: string) => {
    if (p === 'unit' || p === 'weth') return;
    if (!p || typeof p !== 'object' || !/^0x[0-9a-fA-F]{40}$/.test(p.feed) || !Number.isSafeInteger(p.decimals) || !Number.isSafeInteger(p.maxAgeSeconds) || p.maxAgeSeconds <= 0) {
      fail(`${where}.price must be "unit", "weth" or { feed, decimals, maxAgeSeconds }`);
    }
  };
  c.assets.forEach((a, i) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a.address) || !Number.isSafeInteger(a.decimals) || typeof a.symbol !== 'string') fail(`assets[${i}] needs address, symbol and decimals`);
    price(a.price, `assets[${i}]`);
  });
  if (!Array.isArray(c.strategies)) fail('strategies must be a list (empty for none)');
  if (!Array.isArray(c.liabilities)) fail('liabilities must be a list (empty for none)');
  c.liabilities.forEach((l, i) => {
    if (typeof l.label !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(l.asset) || !/^[0-9]+$/.test(l.amount)) fail(`liabilities[${i}] needs label, asset and amount`);
    price(l.price, `liabilities[${i}]`);
  });
  if (typeof c.includePol !== 'boolean') fail('includePol must be true or false');
  if (!Number.isSafeInteger(c.graceSeconds) || c.graceSeconds < 0) fail('graceSeconds must be zero or more');
  return c;
}

// ---------------------------------------------------------------------------------------------------------------

export type SnapshotRead = Readonly<{ id: number; epochId: number; toBlock: number; status: 'proposed' | 'confirmed' | 'voided' }>;

export type NavAction = Readonly<{ kind: 'publish'; epochId: number; reason: string } | { kind: 'none'; reason: string }>;

/**
 * The last closed epoch, if no snapshot that still stands (proposed or confirmed) covers it and its grace has passed.
 * A voided snapshot does not count: it is the publisher's to replace.
 */
export function decideNavEpoch(input: Readonly<{ currentEpoch: number; epochEnd: number; now: number; graceSeconds: number; snapshots: readonly SnapshotRead[] }>): NavAction {
  const target = input.currentEpoch - 1;
  if (target < 1) return { kind: 'none', reason: 'no epoch has closed yet' };
  const standing = input.snapshots.filter(s => s.status !== 'voided');
  const latest = standing.reduce<SnapshotRead | null>((best, s) => (best === null || s.epochId > best.epochId ? s : best), null);
  if (latest && latest.epochId >= target) return { kind: 'none', reason: `epoch ${target} has snapshot #${latest.id} (${latest.status})` };
  const ready = input.epochEnd + input.graceSeconds;
  if (input.now < ready) return { kind: 'none', reason: `epoch ${target} closed ${input.now - input.epochEnd}s ago; waiting ${input.graceSeconds}s before reading it` };
  return { kind: 'publish', epochId: target, reason: `epoch ${target} has closed and no standing snapshot covers it` };
}

// ---------------------------------------------------------------------------------------------------------------

export type NavReads = Readonly<{
  chainId: number;
  epochId: number;
  fromBlock: number;
  toBlock: number;
  blockTime: number;
  excluded: Readonly<{ pot: string; play: string }>;
  completeSupply: bigint;
  unitDecimals: number;
  unitAddress: string;
  /** Settlement atoms per whole WETH at `toBlock`, and its source; null where no WETH price is configured. */
  unitPerWeth: Readonly<{ value: bigint; source: string; at: number }> | null;
  /** Per configured feed address: its answer at `toBlock` and when it was written. */
  feeds: Readonly<Record<string, Readonly<{ answer: bigint; updatedAt: number }>>>;
  /** Per holder and asset: the balance at `toBlock`. */
  balances: readonly Readonly<{ holder: string; asset: string; amount: bigint }>[];
  pol: Readonly<{ tokenId: number; token0: string; token1: string; amount0: bigint; amount1: bigint; venue: string }> | null;
  strategies: readonly Readonly<{ adapter: string; value: bigint }>[];
}>;

export class NavPriceError extends Error {}

/** The price of one whole unit of an asset, in settlement atoms, with its source and time. */
function priceOf(price: NavPrice, reads: NavReads, what: string): Readonly<{ priceScaled: string; priceSource: string; priceAt: number }> {
  if (price === 'unit') return { priceScaled: (BigInt(10) ** BigInt(reads.unitDecimals)).toString(), priceSource: 'the settlement asset itself', priceAt: reads.blockTime };
  if (price === 'weth') {
    if (!reads.unitPerWeth) throw new NavPriceError(`${what} is priced in WETH, but no WETH price was read`);
    return { priceScaled: reads.unitPerWeth.value.toString(), priceSource: reads.unitPerWeth.source, priceAt: reads.unitPerWeth.at };
  }
  const feed = reads.feeds[price.feed.toLowerCase()];
  if (!feed) throw new NavPriceError(`${what}: the feed ${price.feed} was not read`);
  if (feed.answer <= BigInt(0)) throw new NavPriceError(`${what}: the feed ${price.feed} answered ${feed.answer}`);
  if (reads.blockTime - feed.updatedAt > price.maxAgeSeconds) throw new NavPriceError(`${what}: the feed ${price.feed} was ${reads.blockTime - feed.updatedAt}s old at block ${reads.toBlock}`);
  // Dollars at the feed's decimals into settlement atoms, reading one settlement unit as one dollar.
  const priceScaled = (feed.answer * BigInt(10) ** BigInt(reads.unitDecimals)) / BigInt(10) ** BigInt(price.decimals);
  return { priceScaled: priceScaled.toString(), priceSource: `chainlink:${price.feed.toLowerCase()}`, priceAt: feed.updatedAt };
}

/** The calculator input for one epoch. Zero balances are left out; everything else is named with its source. */
export function buildNavInput(config: NavJobConfig, reads: NavReads): NAVInput {
  const holdings: Holding[] = [];
  const assets = new Map(config.assets.map(a => [a.address.toLowerCase(), a]));
  const totals = new Map<string, bigint>();
  for (const b of reads.balances) totals.set(b.asset.toLowerCase(), (totals.get(b.asset.toLowerCase()) ?? BigInt(0)) + b.amount);
  for (const [asset, amount] of totals) {
    if (amount === BigInt(0)) continue;
    const a = assets.get(asset);
    if (!a) throw new NavPriceError(`a balance of ${asset} was read but the asset is not configured`);
    holdings.push({ asset, symbol: a.symbol, decimals: a.decimals, amount: amount.toString(), ...priceOf(a.price, reads, a.symbol) });
  }
  // A strategy position is reported by its adapter in settlement atoms: one line each, at one atom per atom.
  for (const s of reads.strategies) {
    if (s.value === BigInt(0)) continue;
    holdings.push({
      asset: reads.unitAddress.toLowerCase(), symbol: `strategy:${s.adapter.toLowerCase()}`, decimals: reads.unitDecimals, amount: s.value.toString(),
      priceScaled: (BigInt(10) ** BigInt(reads.unitDecimals)).toString(), priceSource: `positionValue of ${s.adapter.toLowerCase()}`, priceAt: reads.blockTime,
    });
  }
  const lpPositions: LpPosition[] = [];
  if (reads.pol) {
    const leg = (asset: string, amount: bigint) => {
      const a = assets.get(asset.toLowerCase());
      const isPot = asset.toLowerCase() === reads.excluded.pot.toLowerCase();
      // The POT leg is dropped by the calculator whatever its price; any other leg must be a configured asset.
      if (!a && !isPot) throw new NavPriceError(`the pool position holds ${asset}, which is not a configured asset`);
      return { asset: asset.toLowerCase(), symbol: a?.symbol ?? 'POT', decimals: a?.decimals ?? 18, amount: amount.toString(), priceScaled: a ? priceOf(a.price, reads, a.symbol).priceScaled : '0' };
    };
    lpPositions.push({
      venue: reads.pol.venue.toLowerCase(), tokenId: reads.pol.tokenId,
      legs: [leg(reads.pol.token0, reads.pol.amount0), leg(reads.pol.token1, reads.pol.amount1)],
      priceSource: 'the pool at the epoch’s last block', priceAt: reads.blockTime,
    });
  }
  const liabilities: Liability[] = config.liabilities.map(l => ({ label: l.label, asset: l.asset.toLowerCase(), decimals: l.decimals, amount: l.amount, priceScaled: priceOf(l.price, reads, l.label).priceScaled }));
  return {
    chainId: reads.chainId, epochId: reads.epochId, fromBlock: reads.fromBlock, toBlock: reads.toBlock, algorithmVersion: config.algorithmVersion,
    excluded: reads.excluded, completeSupply: reads.completeSupply.toString(), holdings, lpPositions, liabilities,
  };
}
