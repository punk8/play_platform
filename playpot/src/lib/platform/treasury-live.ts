/**
 * The treasury's stage-2 and stage-3 figures, read from the chain at request time: the six seat counters, locked
 * and unclaimed principal, principal already returned, and the buyback totals by destination. The indexed ledger
 * covers the stage-1 contracts only, which is why these were zeros on the page before; with the contracts not
 * configured they still are, and the page says the stage has not opened.
 */
import { createPublicClient, http, type Address } from 'viem';
import { buybackAbi, erc20Abi, seatsAbi } from './abi';
import { robinhoodChain, withLagRetry } from './chain';
import type { Stage2Config } from './config';
import type { LedgerTreasury, PlatformLedger } from './read-model';
import { SCAN_LIMIT } from './stage2';

const POSITION_STATES = ['pending', 'active', 'exiting', 'withdrawn', 'closed'] as const;

export type RawPosition = { houseId: bigint; seats: bigint; unwithdrawnSeats: bigint; principal: bigint; exitingSeats: bigint; activateAt: bigint; activatedAt: bigint; minLockEnd: bigint; exitReadyAt: bigint; state: number };

export type TreasuryLive = Readonly<{
  seats: LedgerTreasury['seats'] | null;
  lockedPrincipalAtoms: string | null;
  unclaimedSaleAtoms: string | null;
  /** POT in the sale reserve that no settled buyer is owed: the unsold part of the sale line. */
  saleInventoryAtoms: string | null;
  principalWithdrawnAtoms: string | null;
  buyback: LedgerTreasury['buyback'] | null;
  /** Seats inside their minimum lock (active batches whose lock has not ended, and batches not opened yet). */
  unlocks: LedgerTreasury['unlocks'] | null;
  /** True when there were more positions than one page reads, so active and closed are lower bounds. */
  truncated: boolean;
}>;

export type SeatFold = Readonly<{ active: bigint; withdrawn: bigint; lockedSeats: bigint; pendingSeats: bigint; nextUnlock: bigint | null }>;

/**
 * The seat counters from the positions scanned. `active` is the contract's own `eligibleSeats` of every batch that
 * is neither pending nor closed: a batch that has withdrawn part of its seats (`Withdrawn`) keeps earning with the
 * rest, so it counts. `withdrawn` is `seats - unwithdrawnSeats` whatever the state; it is the "closed" counter and
 * the principal returned so far is `withdrawn * POT_PER_SEAT`.
 */
export function foldPositions(positions: readonly (RawPosition & { eligible: bigint })[], now: bigint): SeatFold {
  let active = BigInt(0);
  let withdrawn = BigInt(0);
  let lockedSeats = BigInt(0);
  let pendingSeats = BigInt(0);
  let nextUnlock: bigint | null = null;
  for (const position of positions) {
    const state = POSITION_STATES[position.state];
    if (state !== 'pending' && state !== 'closed') active += position.eligible;
    withdrawn += position.seats - position.unwithdrawnSeats;
    if (state === 'pending') pendingSeats += position.unwithdrawnSeats;
    if (state === 'active' && position.minLockEnd > now) {
      lockedSeats += position.unwithdrawnSeats;
      if (nextUnlock === null || position.minLockEnd < nextUnlock) nextUnlock = position.minLockEnd;
    }
  }
  return { active, withdrawn, lockedSeats, pendingSeats, nextUnlock };
}

export async function readTreasuryLive(stage2: Stage2Config | null, buyback: string | null, chain: { chainId: number; rpcUrl: string; explorerUrl: string } | null): Promise<TreasuryLive> {
  const empty: TreasuryLive = { seats: null, lockedPrincipalAtoms: null, unclaimedSaleAtoms: null, saleInventoryAtoms: null, principalWithdrawnAtoms: null, buyback: null, unlocks: null, truncated: false };
  const target = stage2 ?? chain;
  if (!target || (!stage2 && !buyback)) return empty;
  const pub = withLagRetry(createPublicClient({ chain: robinhoodChain(target.chainId, target.rpcUrl, target.explorerUrl), transport: http(target.rpcUrl || undefined, { timeout: 15_000, retryCount: 2 }) }));
  const head = await pub.getBlock({ blockTag: 'latest' });
  const at = head.number;
  const now = head.timestamp;
  const read = <T,>(address: string, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address: address as Address, abi: abi as never, functionName: functionName as never, args: args as never, blockNumber: at }) as Promise<T>;
  let result: TreasuryLive = empty;
  if (stage2) {
    const [cap, perSeat, everIssued, unclaimed, reservedOpen, count, vault, reserve, token] = await Promise.all([
      read<bigint>(stage2.seats, seatsAbi, 'SEAT_CAP'), read<bigint>(stage2.seats, seatsAbi, 'POT_PER_SEAT'), read<bigint>(stage2.seats, seatsAbi, 'everIssued'),
      read<bigint>(stage2.seats, seatsAbi, 'committedUnclaimed'), read<bigint>(stage2.seats, seatsAbi, 'reservedOpen'), read<bigint>(stage2.seats, seatsAbi, 'positionCount'),
      read<Address>(stage2.seats, seatsAbi, 'VAULT'), read<Address>(stage2.seats, seatsAbi, 'RESERVE'), read<Address>(stage2.seats, seatsAbi, 'TOKEN'),
    ]);
    const positions: (RawPosition & { eligible: bigint })[] = [];
    const scan = Math.min(Number(count), SCAN_LIMIT);
    for (let id = 1; id <= scan; id++) {
      const position = await read<RawPosition>(stage2.seats, seatsAbi, 'positionOf', [BigInt(id)]);
      const state = POSITION_STATES[position.state];
      const eligible = state === 'pending' || state === 'closed' ? BigInt(0) : await read<bigint>(stage2.seats, seatsAbi, 'eligibleSeats', [BigInt(id)]);
      positions.push({ ...position, eligible });
    }
    const fold = foldPositions(positions, now);
    const accounted = everIssued + unclaimed + reservedOpen;
    const [locked, reserveBalance] = await Promise.all([read<bigint>(token, erc20Abi, 'balanceOf', [vault]), read<bigint>(token, erc20Abi, 'balanceOf', [reserve])]);
    // What the sale reserve owes is the settled, unclaimed seats at the seat price (SeatController.commitSeats); the
    // rest of its balance is the sale line nobody has bought yet, which is inventory, not a claim.
    const unclaimedPot = unclaimed * perSeat;
    const inventory = reserveBalance > unclaimedPot ? reserveBalance - unclaimedPot : BigInt(0);
    result = {
      ...result,
      seats: { active: fold.active.toString(), everIssued: everIssued.toString(), unclaimed: unclaimed.toString(), reservedOpen: reservedOpen.toString(), remaining: (cap > accounted ? cap - accounted : BigInt(0)).toString(), closed: fold.withdrawn.toString(), cap: cap.toString() },
      lockedPrincipalAtoms: locked.toString(), unclaimedSaleAtoms: unclaimedPot.toString(), saleInventoryAtoms: inventory.toString(), principalWithdrawnAtoms: (fold.withdrawn * perSeat).toString(),
      unlocks: { status: 'live', lockedSeats: fold.lockedSeats.toString(), pendingSeats: fold.pendingSeats.toString(), nextUnlock: fold.nextUnlock === null ? null : Number(fold.nextUnlock) },
      truncated: Number(count) > SCAN_LIMIT,
    };
  }
  if (buyback) {
    const [burned, restocked, pooled, delivered] = await Promise.all(['burnedTotal', 'restockedTotal', 'liquidityTotal', 'partnerDeliveredTotal'].map(name => read<bigint>(buyback, buybackAbi, name)));
    result = { ...result, buyback: { burnedAtoms: burned.toString(), restockedAtoms: restocked.toString(), pooledAtoms: pooled.toString(), deliveredAtoms: delivered.toString() } };
  }
  return result;
}

/** The ledger with the live stage-2/3 figures in place of the zeros the indexed ledger carries for them. */
export function withTreasuryLive(ledger: PlatformLedger, live: TreasuryLive): PlatformLedger {
  const t = ledger.treasury;
  return {
    ...ledger,
    treasury: {
      ...t,
      seats: live.seats ?? t.seats,
      lockedPrincipalAtoms: live.lockedPrincipalAtoms ?? t.lockedPrincipalAtoms,
      unclaimedSaleAtoms: live.unclaimedSaleAtoms ?? t.unclaimedSaleAtoms,
      ...(live.saleInventoryAtoms === null ? {} : { saleInventoryAtoms: live.saleInventoryAtoms }),
      principalWithdrawnAtoms: live.principalWithdrawnAtoms ?? t.principalWithdrawnAtoms,
      buyback: live.buyback ?? t.buyback,
      unlocks: live.unlocks ?? t.unlocks,
    },
  };
}
