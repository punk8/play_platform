/**
 * Stage 5 reads: the bond programs (K5-2) and the issuance guard they are measured against (K5-1).
 *
 * Read from the chain on every request, at one block, so the figures on a page agree with each other. Nothing
 * is estimated and nothing is cached.
 *
 * Stage 5's own precondition is not a parameter: V0.4 page 29 requires real market depth, a valid NAV and
 * capacity before a bond may be sold, and none of those exist. So the page's honest state is **not open** —
 * it says so rather than rendering an empty table that looks like a live one with nothing in it.
 */
import { createPublicClient, http, type Address } from 'viem';
import { bondAbi, erc20Abi, issuanceAbi } from './abi';
import { robinhoodChain, withLagRetry } from './chain';
import type { Stage5Config } from './config';

/** A depository has tens of programs and a wallet has tens of positions, not millions. */
export const STAGE5_SCAN_LIMIT = 200;

export type BondProgram = Readonly<{
  programId: number;
  asset: string;
  assetSymbol: string;
  assetDecimals: number;
  discountBps: number;
  vestingSeconds: number;
  capacity: string;
  sold: string;
  remaining: string;
  opensAt: number;
  closesAt: number;
  closed: boolean;
  /** `null` when no quote has been published; `expired` when one has but it is past its time. */
  quote: Readonly<{ referencePrice: string; assetPrice: string; observationWindow: number; expiresAt: number; expired: boolean }> | null;
}>;

export type BondPosition = Readonly<{
  positionId: number;
  programId: number;
  owner: string;
  assetIn: string;
  potCommitted: string;
  claimed: string;
  vested: string;
  claimable: string;
  start: number;
  end: number;
}>;

export type BondState = Readonly<{
  blockNumber: number;
  /** The chain's clock at that block; windows and quote expiries are judged by it, not by the reader's clock. */
  blockTimestamp: number;
  sellingPaused: boolean;
  issuingPaused: boolean;
  /** The floor an issuance may never take backing below. `null` when it has not been initialised. */
  guard: string | null;
  programs: readonly BondProgram[];
  /** True when there are more programs than the scan covered, so a page never silently shows part of a list. */
  truncated: boolean;
}>;

function clientFor(config: Stage5Config) {
  return withLagRetry(createPublicClient({ chain: robinhoodChain(config.chainId, config.rpcUrl, config.explorerUrl), transport: http(config.rpcUrl) }));
}

export async function readBondState(config: Stage5Config, asOf?: number): Promise<BondState> {
  const client = clientFor(config);
  const blockNumber = asOf ?? Number(await client.getBlockNumber({ cacheTime: 0 }));
  const bonds = config.bonds as Address;
  const issuance = config.issuance as Address;
  const at = { blockNumber: BigInt(blockNumber) } as const;

  const [count, sellingPaused, issuingPaused, guardSet, guard] = await Promise.all([
    client.readContract({ address: bonds, abi: bondAbi, functionName: 'programCount', ...at }),
    client.readContract({ address: bonds, abi: bondAbi, functionName: 'sellingPaused', ...at }),
    client.readContract({ address: issuance, abi: issuanceAbi, functionName: 'issuingPaused', ...at }),
    client.readContract({ address: issuance, abi: issuanceAbi, functionName: 'guardSet', ...at }),
    client.readContract({ address: issuance, abi: issuanceAbi, functionName: 'bGuard', ...at }),
  ]);

  const total = Number(count);
  const scanned = Math.min(total, STAGE5_SCAN_LIMIT);
  const programs: BondProgram[] = [];
  const blockTimestamp = Number((await client.getBlock({ blockNumber: BigInt(blockNumber) })).timestamp);
  for (let id = 1; id <= scanned; id++) {
    const program = await client.readContract({ address: bonds, abi: bondAbi, functionName: 'programOf', args: [BigInt(id)], ...at });
    if (!program.exists) continue;
    const quote = await client.readContract({ address: bonds, abi: bondAbi, functionName: 'quoteOf', args: [BigInt(id)], ...at });
    const symbol = await client.readContract({ address: program.asset, abi: erc20Abi, functionName: 'symbol', ...at }).catch(() => 'the bond asset');
    const now = blockTimestamp;
    programs.push(Object.freeze({
      programId: id,
      asset: program.asset,
      assetSymbol: symbol as string,
      assetDecimals: Number(program.assetDecimals),
      discountBps: Number(program.discountBps),
      vestingSeconds: Number(program.vestingSeconds),
      capacity: program.capacity.toString(),
      sold: program.sold.toString(),
      remaining: (program.capacity - program.sold).toString(),
      opensAt: Number(program.opensAt),
      closesAt: Number(program.closesAt),
      closed: program.closed,
      // A quote with no reference price was never published; one past its time is published but unusable,
      // and those are different things a reader has to be able to tell apart.
      quote: quote.referencePrice === BigInt(0) ? null : Object.freeze({
        referencePrice: quote.referencePrice.toString(),
        assetPrice: quote.assetPrice.toString(),
        observationWindow: Number(quote.observationWindow),
        expiresAt: Number(quote.expiresAt),
        expired: now >= Number(quote.expiresAt),
      }),
    }));
  }

  return Object.freeze({
    blockNumber,
    blockTimestamp,
    sellingPaused: Boolean(sellingPaused),
    issuingPaused: Boolean(issuingPaused),
    guard: guardSet ? (guard as bigint).toString() : null,
    programs: Object.freeze(programs),
    truncated: total > scanned,
  });
}

export type WalletBondPositions = Readonly<{
  positions: readonly BondPosition[];
  /** The newest `STAGE5_SCAN_LIMIT` positions were walked and older ones were not; the panel says so. */
  truncated: boolean;
}>;

/**
 * A wallet's own positions. Walked rather than indexed, because a depository has tens of them, not millions; the
 * walk runs newest first, so a purchase just made is always among those read, and it is bounded and says when it is.
 */
export async function readBondPositions(config: Stage5Config, wallet: string, asOf?: number): Promise<WalletBondPositions> {
  const client = clientFor(config);
  const blockNumber = asOf ?? Number(await client.getBlockNumber({ cacheTime: 0 }));
  const bonds = config.bonds as Address;
  const at = { blockNumber: BigInt(blockNumber) } as const;
  const total = Number(await client.readContract({ address: bonds, abi: bondAbi, functionName: 'positionCount', ...at }));
  const scanned = Math.min(total, STAGE5_SCAN_LIMIT);
  const owner = wallet.toLowerCase();
  const positions: BondPosition[] = [];
  for (let id = total; id > total - scanned; id--) {
    const p = await client.readContract({ address: bonds, abi: bondAbi, functionName: 'positionOf', args: [BigInt(id)], ...at });
    if (p.owner.toLowerCase() !== owner) continue;
    const [vested, claimable] = await Promise.all([
      client.readContract({ address: bonds, abi: bondAbi, functionName: 'vestedOf', args: [BigInt(id)], ...at }),
      client.readContract({ address: bonds, abi: bondAbi, functionName: 'claimableOf', args: [BigInt(id)], ...at }),
    ]);
    positions.push(Object.freeze({
      positionId: id,
      programId: Number(p.programId),
      owner: p.owner,
      assetIn: p.assetIn.toString(),
      potCommitted: p.potCommitted.toString(),
      claimed: p.claimed.toString(),
      vested: (vested as bigint).toString(),
      claimable: (claimable as bigint).toString(),
      start: Number(p.start),
      end: Number(p.end),
    }));
  }
  return Object.freeze({ positions: Object.freeze(positions.reverse()), truncated: total > scanned });
}

export type BondView =
  | Readonly<{ state: 'not-open'; message: string }>
  | Readonly<{ state: 'unreadable'; message: string }>
  | Readonly<{ state: 'ready'; bond: BondState }>;

/**
 * What the page shows. With nothing deployed the state is `not-open` and the message says why — not an empty
 * table, which reads as "a live market with no programs in it" and is a different claim entirely.
 */
export function bondView(config: Stage5Config | null, bond: BondState | null, error?: string): BondView {
  if (config === null) {
    return Object.freeze({
      state: 'not-open' as const,
      message: 'Bonds are stage 5. No depository is configured, because stage 5 needs real market depth, a valid NAV and thirty days of price history before it can open, and none of those exist yet. Nothing here is live and nothing here is a forecast.',
    });
  }
  if (bond === null) {
    return Object.freeze({
      state: 'unreadable' as const,
      message: error ?? 'The chain could not be read, so this page has no figures rather than stale ones.',
    });
  }
  return Object.freeze({ state: 'ready' as const, bond });
}
