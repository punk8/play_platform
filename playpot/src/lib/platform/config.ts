import type { AllocationPolicy } from './accounting';
import type { StageContract } from './abi';
import type { PlatformAddresses } from './indexer';
import type { CostLine, LedgerConfig } from './read-model';
import type { PublicChainConfig } from './public';

export type { PublicChainConfig } from './public';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function address(name: string): string | null {
  const value = process.env[name];
  return value && ADDRESS.test(value) ? value.toLowerCase() : null;
}

function integer(name: string, fallback: number): number {
  const raw = process.env[name];
  // Unset or blank is the documented default. `Number('')` is 0, which used to pass as a value: an unset
  // PLATFORM_CONFIRMATIONS indexed to the head, and an unset PLATFORM_MAX_BLOCKS stepped one block at a time.
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** An indexer setting a typo would make quietly dangerous (how far behind the head to index): refused, not replaced. */
function strictInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a whole number, not "${raw}"`);
  return value;
}

/** A non-negative integer setting read at request time (server only). */
export const integerEnv = integer;

function bps(name: string): number {
  const value = integer(name, 0);
  return value > 10000 ? 0 : value;
}

function costs(): readonly CostLine[] {
  try {
    const parsed: unknown = JSON.parse(process.env.PLATFORM_COSTS_JSON || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap(line => {
      if (typeof line !== 'object' || line === null) return [];
      const { epochId, asset, amountAtoms, label } = line as Record<string, unknown>;
      if (!Number.isSafeInteger(epochId) || typeof asset !== 'string' || !ADDRESS.test(asset) || typeof amountAtoms !== 'string' || !/^(0|[1-9][0-9]*)$/.test(amountAtoms) || typeof label !== 'string') return [];
      return [{ epochId: epochId as number, asset: asset.toLowerCase(), amountAtoms, label }];
    });
  } catch {
    return [];
  }
}

export type PlatformConfig = LedgerConfig & Readonly<{ rpcUrl: string; explorerUrl: string; confirmations: number; maxBlocks: number; startBlock: number }>;

/**
 * Stages 2 to 5 for the ledger indexer: each contract is indexed once its address is set, and none is required. The
 * stage-1 ledger never starts needing them (a missing one is simply not indexed). The public addresses the pages
 * already read are reused; the rest are named for the indexer alone.
 */
function stageIndexAddresses(): Partial<Record<StageContract, string>> {
  const stage: Readonly<Record<StageContract, string | null>> = {
    sale: address('NEXT_PUBLIC_PLATFORM_SALE'),
    seats: address('NEXT_PUBLIC_PLATFORM_SEATS'),
    houses: address('NEXT_PUBLIC_PLATFORM_HOUSES'),
    polManager: address('PLATFORM_POL_MANAGER'),
    partnerManager: address('NEXT_PUBLIC_PLATFORM_DISTRIBUTIONS'),
    partnerDistributor: address('PLATFORM_PARTNER_DISTRIBUTOR'),
    buyback: address('NEXT_PUBLIC_PLATFORM_BUYBACK'),
    capitalPolicy: address('PLATFORM_CAPITAL_POLICY'),
    nav: address('PLATFORM_NAV'),
    issuance: address('NEXT_PUBLIC_PLATFORM_ISSUANCE'),
    bonds: address('NEXT_PUBLIC_PLATFORM_BONDS'),
    buybackVenue: address('PLATFORM_BUYBACK_VENUE'),
    potOracle: address('PLATFORM_POT_ORACLE'),
  };
  return Object.fromEntries(Object.entries(stage).filter(([, value]) => value !== null)) as Partial<Record<StageContract, string>>;
}

/** Server-side platform configuration; null until the chain and every contract address are set. */
export function platformConfig(): PlatformConfig | null {
  const chainId = integer('NEXT_PUBLIC_PLATFORM_CHAIN_ID', 0);
  const addresses = {
    registry: address('NEXT_PUBLIC_PLATFORM_REGISTRY'),
    collector: address('NEXT_PUBLIC_PLATFORM_COLLECTOR'),
    vault: address('NEXT_PUBLIC_PLATFORM_VAULT'),
    controller: address('NEXT_PUBLIC_PLATFORM_CONTROLLER'),
    reserve: address('NEXT_PUBLIC_PLATFORM_RESERVE'),
    manager: address('NEXT_PUBLIC_PLATFORM_MANAGER'),
    distributor: address('NEXT_PUBLIC_PLATFORM_DISTRIBUTOR'),
    pot: address('NEXT_PUBLIC_PLATFORM_POT'),
    unit: address('NEXT_PUBLIC_PLATFORM_UNIT'),
  };
  // Rollpot's round contract is indexed alongside the platform when it is configured; it is not required.
  const rounds = address('NEXT_PUBLIC_ROLLPOT_ROUNDS');
  const t0 = integer('NEXT_PUBLIC_PLATFORM_EPOCH_T0', 0);
  const length = integer('NEXT_PUBLIC_PLATFORM_EPOCH_LENGTH', 30 * 86400);
  if (!chainId || !t0 || !length || Object.values(addresses).some(value => value === null)) return null;
  const policy: AllocationPolicy = {
    retainedBps: bps('PLATFORM_POLICY_RETAINED_BPS'),
    buybackBps: bps('PLATFORM_POLICY_BUYBACK_BPS'),
    polBps: bps('PLATFORM_POLICY_POL_BPS'),
    growthBps: bps('PLATFORM_POLICY_GROWTH_BPS'),
    partnerBps: bps('PLATFORM_POLICY_PARTNER_BPS'),
  };
  const sum = Object.values(policy).reduce((total, value) => total + value, 0);
  return {
    chainId,
    addresses: { ...(addresses as PlatformAddresses), ...(rounds ? { rounds } : {}), ...stageIndexAddresses() },
    epoch: { t0, length },
    assets: {
      unit: { address: addresses.unit as string, symbol: process.env.NEXT_PUBLIC_UNIT_SYMBOL || 'U', decimals: integer('NEXT_PUBLIC_UNIT_DECIMALS', 6) },
      pot: { address: addresses.pot as string, symbol: process.env.NEXT_PUBLIC_POT_SYMBOL || 'POT', decimals: 18 },
    },
    policy: sum > 10000 ? { retainedBps: 0, buybackBps: 0, polBps: 0, growthBps: 0, partnerBps: 0 } : policy,
    costs: costs(),
    rpcUrl: process.env.NEXT_PUBLIC_PLATFORM_RPC_URL || '',
    explorerUrl: process.env.NEXT_PUBLIC_PLATFORM_EXPLORER_URL || '',
    confirmations: strictInteger('PLATFORM_CONFIRMATIONS', 20),
    maxBlocks: Math.max(1, strictInteger('PLATFORM_MAX_BLOCKS', 2000)),
    startBlock: strictInteger('PLATFORM_START_BLOCK', 0),
  };
}

/**
 * What the browser needs to send a platform or Rollpot transaction: the chain, its RPC and explorer, and the
 * contract addresses the wallet actions call. Read on the server at request time and handed to the client through
 * `<Providers config={publicConfig()}>`, never read in the browser: Next.js only inlines `process.env.NEXT_PUBLIC_X`
 * written out in full, so a lookup by name there sees nothing, and every wallet action would have gone to chain 0
 * and an empty address. `tests/client-config.test.mjs` keeps browser code from reading the environment again.
 */
export function publicConfig(): PublicChainConfig {
  return Object.freeze({
    chainId: integer('NEXT_PUBLIC_PLATFORM_CHAIN_ID', 0),
    rpcUrl: process.env.NEXT_PUBLIC_PLATFORM_RPC_URL || '',
    explorerUrl: process.env.NEXT_PUBLIC_PLATFORM_EXPLORER_URL || '',
    potSymbol: process.env.NEXT_PUBLIC_POT_SYMBOL || 'POT',
    addresses: Object.freeze({
      distributor: address('NEXT_PUBLIC_PLATFORM_DISTRIBUTOR'),
      sale: address('NEXT_PUBLIC_PLATFORM_SALE'),
      seats: address('NEXT_PUBLIC_PLATFORM_SEATS'),
      houses: address('NEXT_PUBLIC_PLATFORM_HOUSES'),
      seatPower: address('NEXT_PUBLIC_PLATFORM_SEAT_POWER'),
      distributions: address('NEXT_PUBLIC_PLATFORM_DISTRIBUTIONS'),
      growth: address('NEXT_PUBLIC_PLATFORM_GROWTH'),
      bonds: address('NEXT_PUBLIC_PLATFORM_BONDS'),
      issuance: address('NEXT_PUBLIC_PLATFORM_ISSUANCE'),
      rounds: address('NEXT_PUBLIC_ROLLPOT_ROUNDS'),
    }),
  });
}

/**
 * Stage 2 (the founding sale, the seat ledger, Houses and seat power). Null until every address is set, so the
 * pages keep their honest "not open" state rather than half a form.
 */
export type Stage2Config = Readonly<{
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  sale: string;
  seats: string;
  houses: string;
  seatPower: string;
}>;

export function stage2Config(): Stage2Config | null {
  const chainId = integer('NEXT_PUBLIC_PLATFORM_CHAIN_ID', 0);
  const sale = address('NEXT_PUBLIC_PLATFORM_SALE');
  const seats = address('NEXT_PUBLIC_PLATFORM_SEATS');
  const houses = address('NEXT_PUBLIC_PLATFORM_HOUSES');
  const seatPower = address('NEXT_PUBLIC_PLATFORM_SEAT_POWER');
  if (!chainId || !sale || !seats || !houses || !seatPower) return null;
  return Object.freeze({
    chainId,
    rpcUrl: process.env.NEXT_PUBLIC_PLATFORM_RPC_URL || '',
    explorerUrl: process.env.NEXT_PUBLIC_PLATFORM_EXPLORER_URL || '',
    sale, seats, houses, seatPower,
  });
}

/** Stage 3 (K3-1 partner distributions, K3-3 growth rounds): all or nothing, like stage 2. */
export type Stage3Config = Readonly<{
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  distributions: string;
  growth: string;
  houses: string;
  seatPower: string;
}>;

export function stage3Config(): Stage3Config | null {
  const chainId = integer('NEXT_PUBLIC_PLATFORM_CHAIN_ID', 0);
  const distributions = address('NEXT_PUBLIC_PLATFORM_DISTRIBUTIONS');
  const growth = address('NEXT_PUBLIC_PLATFORM_GROWTH');
  const houses = address('NEXT_PUBLIC_PLATFORM_HOUSES');
  const seatPower = address('NEXT_PUBLIC_PLATFORM_SEAT_POWER');
  if (!chainId || !distributions || !growth || !houses || !seatPower) return null;
  return Object.freeze({
    chainId,
    rpcUrl: process.env.NEXT_PUBLIC_PLATFORM_RPC_URL || '',
    explorerUrl: process.env.NEXT_PUBLIC_PLATFORM_EXPLORER_URL || '',
    distributions, growth, houses, seatPower,
  });
}



/** The buyback executor (stage 3), read by the treasury for the totals by destination; null until it is deployed. */
export function buybackAddress(): string | null {
  return address('NEXT_PUBLIC_PLATFORM_BUYBACK');
}

/** Stage 5: the bond depository and the issuance controller. Both must be named, or the page is not open. */
export type Stage5Config = Readonly<{
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  bonds: string;
  issuance: string;
}>;

export function stage5Config(): Stage5Config | null {
  const chainId = integer('NEXT_PUBLIC_PLATFORM_CHAIN_ID', 0);
  const bonds = address('NEXT_PUBLIC_PLATFORM_BONDS');
  const issuance = address('NEXT_PUBLIC_PLATFORM_ISSUANCE');
  if (!chainId || !bonds || !issuance) return null;
  return Object.freeze({
    chainId,
    rpcUrl: process.env.NEXT_PUBLIC_PLATFORM_RPC_URL || '',
    explorerUrl: process.env.NEXT_PUBLIC_PLATFORM_EXPLORER_URL || '',
    bonds, issuance,
  });
}
