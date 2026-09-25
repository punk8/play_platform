/**
 * Stage 2 reads: the founding sale, the seat ledger, a wallet's allocations and its House.
 *
 * Read from the chain on every request, at one block, so the figures on a page agree with each other. Nothing is
 * estimated and nothing is cached: when the chain cannot be read the page says so rather than showing a stale
 * number. The scans over allocations and positions are bounded, and the bound is reported, so a page never
 * silently shows part of a list.
 */
import { createPublicClient, http, type Address } from 'viem';
import { houseRegistryAbi, saleAbi, saleEscrowAbi, seatPowerAbi, seatsAbi } from './abi';
import { robinhoodChain, withLagRetry } from './chain';
import type { Stage2Config } from './config';

/** A genesis sale has hundreds of allocations, not millions; a page that would need more says so. */
export const SCAN_LIMIT = 2_000;

export const SALE_STATES = ['draft', 'frozen', 'open', 'settled', 'failed'] as const;
export type SaleState = (typeof SALE_STATES)[number];
export const POSITION_STATES = ['pending', 'active', 'exiting', 'withdrawn', 'closed'] as const;
export type PositionState = (typeof POSITION_STATES)[number];

export type SaleTerms = Readonly<{
  priceWeiPerSeat: string;
  seatsForSale: number;
  softCapSeats: number;
  saleStart: number;
  saleEnd: number;
  settleBy: number;
  activationTime: number;
  eligibilityRoot: string;
  termsHash: string;
  uses: readonly Readonly<{ to: string; bps: number }>[];
}>;

export type SaleView = Readonly<{
  chainId: number;
  blockNumber: number;
  blockTimestamp: number;
  state: SaleState;
  /** True only when the terms are frozen and the clock is inside the window. */
  open: boolean;
  seatsSold: number;
  allocationCount: number;
  terms: SaleTerms | null;
  escrow: Readonly<{ received: string; accepted: string; refundable: string; refunded: string }>;
  seats: Readonly<{
    potPerSeat: string;
    seatCap: number;
    minLockSeconds: number;
    exitCooldownSeconds: number;
    reservedOpen: number;
    committedUnclaimed: number;
    everIssued: number;
  }>;
}>;

/**
 * What a visitor should be told about the sale. The contract's own state lags the window: it stays "frozen" until the
 * first subscription and "open" after the window until someone settles it, so the window decides the words.
 */
export type SalePhase = Readonly<{ label: string; kind: 'live' | 'done' | 'off' }>;

export function salePhase(sale: Pick<SaleView, 'state' | 'open' | 'blockTimestamp' | 'terms'>): SalePhase {
  if (sale.state === 'draft') return { label: 'Terms not frozen', kind: 'off' };
  if (sale.state === 'settled') return { label: 'Settled', kind: 'done' };
  if (sale.state === 'failed') return { label: 'Did not reach the floor', kind: 'off' };
  if (sale.open) return { label: 'Sale open', kind: 'live' };
  if (sale.terms && sale.blockTimestamp < sale.terms.saleStart) return { label: 'Terms frozen · opens soon', kind: 'off' };
  return { label: 'Window closed · awaiting settlement', kind: 'off' };
}

export type WalletAllocation = Readonly<{
  allocationId: number;
  seats: number;
  paidWei: string;
  claimed: boolean;
  refunded: boolean;
}>;

export type WalletPosition = Readonly<{
  positionId: number;
  state: PositionState;
  seats: number;
  unwithdrawnSeats: number;
  exitingSeats: number;
  principal: string;
  activateAt: number;
  activatedAt: number;
  minLockEnd: number;
  exitReadyAt: number;
  eligibleSeats: number;
}>;

export type HouseView = Readonly<{
  chainId: number;
  blockNumber: number;
  blockTimestamp: number;
  address: string;
  houseId: number;
  founding: boolean;
  createdAt: number;
  manifestVersion: number;
  seatPower: string;
  positions: readonly WalletPosition[];
  allocations: readonly WalletAllocation[];
  seatsSubscribed: number;
  /** True when a scan hit the bound, so the page can say the list is partial instead of pretending it is whole. */
  truncated: boolean;
}>;

function client(config: Stage2Config) {
  return withLagRetry(createPublicClient({
    chain: robinhoodChain(config.chainId, config.rpcUrl, config.explorerUrl),
    transport: http(config.rpcUrl || undefined, { timeout: 15_000, retryCount: 2 }),
  }));
}

type RawTerms = {
  priceWeiPerSeat: bigint; seatsForSale: bigint; softCapSeats: bigint; saleStart: bigint; saleEnd: bigint; settleBy: bigint;
  activationTime: bigint; eligibilityRoot: `0x${string}`; termsHash: `0x${string}`;
  uses: readonly { to: Address; bps: number }[];
};
type RawAllocation = { subscriber: Address; seats: bigint; paid: bigint; claimed: boolean; refunded: boolean };
type RawPosition = {
  houseId: bigint; seats: bigint; unwithdrawnSeats: bigint; principal: bigint; exitingSeats: bigint;
  activateAt: bigint; activatedAt: bigint; minLockEnd: bigint; exitReadyAt: bigint; state: number;
};

const ZERO_HASH = `0x${'00'.repeat(32)}`;

/** The sale and the seat ledger, read at one block. */
export async function readSale(config: Stage2Config): Promise<SaleView> {
  const pub = client(config);
  const block = await pub.getBlock({ blockTag: 'latest' });
  const at = block.number;
  const sale = config.sale as Address;
  const seats = config.seats as Address;
  const read = <T,>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never, blockNumber: at }) as Promise<T>;
  const [stateIndex, seatsSold, allocationCount, escrowAddress] = await Promise.all([
    read<number>(sale, saleAbi, 'state'),
    read<bigint>(sale, saleAbi, 'seatsSold'),
    read<bigint>(sale, saleAbi, 'allocationCount'),
    read<Address>(sale, saleAbi, 'ESCROW'),
  ]);
  const [received, accepted, refundable, refunded] = await Promise.all([
    read<bigint>(escrowAddress, saleEscrowAbi, 'received'),
    read<bigint>(escrowAddress, saleEscrowAbi, 'accepted'),
    read<bigint>(escrowAddress, saleEscrowAbi, 'refundable'),
    read<bigint>(escrowAddress, saleEscrowAbi, 'refunded'),
  ]);
  const [potPerSeat, seatCap, minLock, cooldown, reservedOpen, committedUnclaimed, everIssued] = await Promise.all([
    read<bigint>(seats, seatsAbi, 'POT_PER_SEAT'),
    read<bigint>(seats, seatsAbi, 'SEAT_CAP'),
    read<bigint>(seats, seatsAbi, 'MIN_LOCK'),
    read<bigint>(seats, seatsAbi, 'EXIT_COOLDOWN'),
    read<bigint>(seats, seatsAbi, 'reservedOpen'),
    read<bigint>(seats, seatsAbi, 'committedUnclaimed'),
    read<bigint>(seats, seatsAbi, 'everIssued'),
  ]);
  const state = SALE_STATES[stateIndex] ?? 'draft';
  // The terms only mean anything once they are frozen; before that they are a zeroed struct.
  const raw = state === 'draft' ? null : await read<RawTerms>(sale, saleAbi, 'terms');
  const terms: SaleTerms | null = raw === null ? null : Object.freeze({
    priceWeiPerSeat: raw.priceWeiPerSeat.toString(),
    seatsForSale: Number(raw.seatsForSale),
    softCapSeats: Number(raw.softCapSeats),
    saleStart: Number(raw.saleStart),
    saleEnd: Number(raw.saleEnd),
    settleBy: Number(raw.settleBy),
    activationTime: Number(raw.activationTime),
    eligibilityRoot: raw.eligibilityRoot,
    termsHash: raw.termsHash,
    uses: Object.freeze(raw.uses.map(use => Object.freeze({ to: use.to.toLowerCase(), bps: Number(use.bps) }))),
  });
  const now = Number(block.timestamp);
  const open = terms !== null && (state === 'frozen' || state === 'open') && now >= terms.saleStart && now < terms.saleEnd;
  return Object.freeze({
    chainId: config.chainId,
    blockNumber: Number(at),
    blockTimestamp: now,
    state,
    open,
    seatsSold: Number(seatsSold),
    allocationCount: Number(allocationCount),
    terms,
    escrow: Object.freeze({ received: received.toString(), accepted: accepted.toString(), refundable: refundable.toString(), refunded: refunded.toString() }),
    seats: Object.freeze({
      potPerSeat: potPerSeat.toString(),
      seatCap: Number(seatCap),
      minLockSeconds: Number(minLock),
      exitCooldownSeconds: Number(cooldown),
      reservedOpen: Number(reservedOpen),
      committedUnclaimed: Number(committedUnclaimed),
      everIssued: Number(everIssued),
    }),
  });
}

/** One wallet's House, its positions and its allocations, read at one block. */
export async function readHouse(config: Stage2Config, wallet: string): Promise<HouseView> {
  const pub = client(config);
  const block = await pub.getBlock({ blockTag: 'latest' });
  const at = block.number;
  const owner = wallet.toLowerCase() as Address;
  const read = <T,>(address: string, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address: address as Address, abi: abi as never, functionName: functionName as never, args: args as never, blockNumber: at }) as Promise<T>;
  const [houseIdRaw, allocationCount, positionCount, seatsSubscribed] = await Promise.all([
    read<bigint>(config.houses, houseRegistryAbi, 'houseIdOf', [owner]),
    read<bigint>(config.sale, saleAbi, 'allocationCount'),
    read<bigint>(config.seats, seatsAbi, 'positionCount'),
    read<bigint>(config.sale, saleAbi, 'seatsOf', [owner]),
  ]);
  const houseId = Number(houseIdRaw);
  let truncated = false;

  const allocations: WalletAllocation[] = [];
  const allocationsToScan = Math.min(Number(allocationCount), SCAN_LIMIT);
  if (Number(allocationCount) > SCAN_LIMIT) truncated = true;
  for (let id = 1; id <= allocationsToScan; id++) {
    const allocation = await read<RawAllocation>(config.sale, saleAbi, 'allocationOf', [BigInt(id)]);
    if (allocation.subscriber.toLowerCase() !== owner) continue;
    allocations.push(Object.freeze({
      allocationId: id,
      seats: Number(allocation.seats),
      paidWei: allocation.paid.toString(),
      claimed: allocation.claimed,
      refunded: allocation.refunded,
    }));
  }

  const positions: WalletPosition[] = [];
  let seatPower = '0';
  if (houseId > 0) {
    seatPower = (await read<bigint>(config.seatPower, seatPowerAbi, 'housePower', [BigInt(houseId)])).toString();
    const positionsToScan = Math.min(Number(positionCount), SCAN_LIMIT);
    if (Number(positionCount) > SCAN_LIMIT) truncated = true;
    for (let id = 1; id <= positionsToScan; id++) {
      const position = await read<RawPosition>(config.seats, seatsAbi, 'positionOf', [BigInt(id)]);
      if (Number(position.houseId) !== houseId) continue;
      positions.push(Object.freeze({
        positionId: id,
        state: POSITION_STATES[position.state] ?? 'pending',
        seats: Number(position.seats),
        unwithdrawnSeats: Number(position.unwithdrawnSeats),
        exitingSeats: Number(position.exitingSeats),
        principal: position.principal.toString(),
        activateAt: Number(position.activateAt),
        activatedAt: Number(position.activatedAt),
        minLockEnd: Number(position.minLockEnd),
        exitReadyAt: Number(position.exitReadyAt),
        eligibleSeats: Number(await read<bigint>(config.seats, seatsAbi, 'eligibleSeats', [BigInt(id)])),
      }));
    }
  }

  const house = houseId > 0
    ? await read<{ owner: Address; rightsManifestHash: `0x${string}`; manifestVersion: number; founding: boolean; createdAt: bigint }>(config.houses, houseRegistryAbi, 'houseOf', [BigInt(houseId)])
    : null;
  return Object.freeze({
    chainId: config.chainId,
    blockNumber: Number(at),
    blockTimestamp: Number(block.timestamp),
    address: owner,
    houseId,
    founding: house?.founding ?? false,
    createdAt: house ? Number(house.createdAt) : 0,
    manifestVersion: house ? Number(house.manifestVersion) : 0,
    seatPower,
    positions: Object.freeze(positions),
    allocations: Object.freeze(allocations),
    seatsSubscribed: Number(seatsSubscribed),
    truncated,
  });
}

/** Whether a sale has an eligibility list at all; with none, nobody may subscribe and the page says so. */
export function eligibilityOpen(terms: SaleTerms | null): boolean {
  return terms !== null && terms.eligibilityRoot !== ZERO_HASH;
}
