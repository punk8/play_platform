import { captureJson } from '../mock/values';
import { parseAtoms } from '../../modules/foundation/money';
import { identifier, record } from '../../modules/foundation/validation';

type ErrorCode = 'INVALID_REWARD_INPUT' | 'UNSUPPORTED_RULES_VERSION' | 'DUPLICATE_WALLET_ENTRY';
const messages: Record<ErrorCode, string> = {
  INVALID_REWARD_INPUT: 'Reward input is invalid.',
  UNSUPPORTED_RULES_VERSION: 'The supplied rules version is not supported.',
  DUPLICATE_WALLET_ENTRY: 'Merge a wallet\'s payments before allocating a round.',
};

export class PlayRewardError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'PlayRewardError';
  }
}

export const RULES_VERSION = 'playpot-v1.3-20260909';

/** Genesis season length. Later seasons have no published parameters yet, so they are out of domain. */
const GENESIS_ROUNDS = 90;
const ROUNDS_PER_TIER = 15;
/** D0 = floor(B * 32 / 945): the first-tier cap that makes 90 halving rounds consume the budget. */
const D0_NUMERATOR = BigInt(32);
const D0_DENOMINATOR = BigInt(945);
const BASIS_POINT_TOTAL = BigInt(10000);
/** Representation bound against oversized inputs, not a business limit on participants. */
const MAX_ENTRIES = 1000;

const CAP_FIELDS = ['seasonBudgetAtoms', 'genesisRoundId', 'rulesVersion'] as const;
const ALLOC_FIELDS = [
  'entries', 'roundCapAtoms', 'rewardBasisPoints', 'priceScaled',
  'priceScale', 'stablecoinUnit', 'playUnit', 'rulesVersion',
] as const;
const ENTRY_FIELDS = ['walletId', 'eligibleAtoms'] as const;

export type RoundCap = Readonly<{
  schemaVersion: 1;
  rulesVersion: typeof RULES_VERSION;
  executionKind: 'simulated-round-cap';
  seasonBudgetAtoms: string;
  genesisRoundId: number;
  halvingIndex: number;
  roundCapAtoms: string;
}>;

export type RoundAllocation = Readonly<{
  schemaVersion: 1;
  rulesVersion: typeof RULES_VERSION;
  executionKind: 'simulated-round-reward-allocation';
  totalEligibleAtoms: string;
  rawQuantityAtoms: string;
  allocatedQuantityAtoms: string;
  capApplied: boolean;
  committedQuantityAtoms: string;
  unallocatedRemainderAtoms: string;
  allocations: readonly Readonly<{ walletId: string; eligibleAtoms: string; rewardAtoms: string }>[];
}>;

export type MergedEntries = Readonly<{
  schemaVersion: 1;
  executionKind: 'simulated-entry-merge';
  entries: readonly Readonly<{ walletId: string; eligibleAtoms: string }>[];
  mergedCount: number;
}>;

function fields(input: unknown, names: readonly string[], label: string): Record<string, unknown> {
  let data: Record<string, unknown>;
  try {
    data = record(captureJson(input).value, names, label);
    if (Reflect.ownKeys(data).length !== names.length) throw new PlayRewardError('INVALID_REWARD_INPUT');
  } catch {
    throw new PlayRewardError('INVALID_REWARD_INPUT');
  }
  if (data.rulesVersion !== undefined && data.rulesVersion !== RULES_VERSION) {
    throw new PlayRewardError('UNSUPPORTED_RULES_VERSION');
  }
  return data;
}

function positive(value: unknown): bigint {
  const parsed = parseAtoms(value);
  if (parsed <= BigInt(0)) throw new PlayRewardError('INVALID_REWARD_INPUT');
  return parsed;
}

/**
 * The per-round issuance ceiling for a genesis round.
 *
 * Halving is driven only by the round number: participation size, pot size and market price do not
 * move it. Round 15 is still the first tier; round 16 is the first halved one.
 */
export function roundCap(input: unknown): RoundCap {
  const data = fields(input, CAP_FIELDS, 'round cap');
  let budget: bigint;
  const roundId = data.genesisRoundId;
  try {
    budget = parseAtoms(data.seasonBudgetAtoms);
    if (typeof roundId !== 'number' || !Number.isSafeInteger(roundId) || roundId < 1 || roundId > GENESIS_ROUNDS) {
      throw new PlayRewardError('INVALID_REWARD_INPUT');
    }
  } catch {
    throw new PlayRewardError('INVALID_REWARD_INPUT');
  }
  // Integer division only: a float divide here would be a rounding path in a money calculation.
  const halvingIndex = Number((BigInt(roundId) - BigInt(1)) / BigInt(ROUNDS_PER_TIER));
  const cap = ((budget * D0_NUMERATOR) / D0_DENOMINATOR) / (BigInt(2) ** BigInt(halvingIndex));
  return Object.freeze({
    schemaVersion: 1 as const,
    rulesVersion: RULES_VERSION,
    executionKind: 'simulated-round-cap' as const,
    seasonBudgetAtoms: budget.toString(),
    genesisRoundId: roundId,
    halvingIndex,
    roundCapAtoms: cap.toString(),
  });
}

function parseEntries(value: unknown, allowDuplicates: boolean): readonly Readonly<{ walletId: string; amount: bigint }>[] {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) throw new PlayRewardError('INVALID_REWARD_INPUT');
  const seen = new Set<string>();
  const parsed = value.map((raw) => {
    let entry: Record<string, unknown>;
    let walletId: string;
    let amount: bigint;
    try {
      entry = record(raw, ENTRY_FIELDS, 'reward entry');
      if (Reflect.ownKeys(entry).length !== ENTRY_FIELDS.length) throw new PlayRewardError('INVALID_REWARD_INPUT');
      walletId = identifier(entry.walletId, 'walletId');
      amount = parseAtoms(entry.eligibleAtoms);
    } catch {
      throw new PlayRewardError('INVALID_REWARD_INPUT');
    }
    if (!allowDuplicates && seen.has(walletId)) throw new PlayRewardError('DUPLICATE_WALLET_ENTRY');
    seen.add(walletId);
    return Object.freeze({ walletId, amount });
  });
  return Object.freeze(parsed);
}

/**
 * Adds up one wallet's separate payments so a round sees each wallet once.
 *
 * The rule revision requires 6 U then 4 U to pay exactly like a single 10 U payment, and
 * `allocateRoundRewards` refuses duplicates, so this is the supported way to satisfy it.
 * Merged entries keep the order in which each wallet first appeared.
 */
export function mergeEntries(input: unknown): MergedEntries {
  const parsed = parseEntries(captureJson(input).value, true);
  const totals = new Map<string, bigint>();
  for (const { walletId, amount } of parsed) {
    totals.set(walletId, (totals.get(walletId) ?? BigInt(0)) + amount);
  }
  const entries = Array.from(totals, ([walletId, amount]) =>
    Object.freeze({ walletId, eligibleAtoms: amount.toString() }));
  return Object.freeze({
    schemaVersion: 1 as const,
    executionKind: 'simulated-entry-merge' as const,
    entries: Object.freeze(entries),
    mergedCount: parsed.length - entries.length,
  });
}

/**
 * Allocates one round's PLAY from existing stock.
 *
 * Q_raw is what the reward rate asks for at the round's settlement price; Q is that capped by the
 * round ceiling. Each wallet then takes its share of Q in proportion to its eligible payment, floored,
 * so the same total pays the same no matter how it is spread across wallets, and no personal ceiling
 * or decreasing weight applies. The per-wallet flooring leaves a remainder that stays unallocated.
 *
 * `allocatedQuantityAtoms` is not the liability: a season ledger must record
 * `committedQuantityAtoms`, the sum actually assigned to wallets.
 *
 * This reads no price and judges no price: validity, freshness and failure handling belong to the
 * price adapter. It decides no eligibility, writes no state, and produces no display value.
 */
export function allocateRoundRewards(input: unknown): RoundAllocation {
  const data = fields(input, ALLOC_FIELDS, 'round allocation');
  const entries = parseEntries(data.entries, false);
  let cap: bigint;
  let price: bigint;
  let scale: bigint;
  let stableUnit: bigint;
  let playUnit: bigint;
  const basisPoints = data.rewardBasisPoints;
  try {
    cap = parseAtoms(data.roundCapAtoms);
    price = positive(data.priceScaled);
    scale = positive(data.priceScale);
    stableUnit = positive(data.stablecoinUnit);
    playUnit = positive(data.playUnit);
    if (typeof basisPoints !== 'number' || !Number.isSafeInteger(basisPoints) ||
        basisPoints < 1 || BigInt(basisPoints) > BASIS_POINT_TOTAL) {
      throw new PlayRewardError('INVALID_REWARD_INPUT');
    }
  } catch (error) {
    throw error instanceof PlayRewardError ? error : new PlayRewardError('INVALID_REWARD_INPUT');
  }

  const total = entries.reduce((sum, entry) => sum + entry.amount, BigInt(0));
  // An empty or fully zero round allocates nothing and never divides.
  const raw = total === BigInt(0)
    ? BigInt(0)
    : (total * BigInt(basisPoints) * scale * playUnit) / (stableUnit * BASIS_POINT_TOTAL * price);
  const allocated = raw > cap ? cap : raw;
  const allocations = entries.map((entry) => Object.freeze({
    walletId: entry.walletId,
    eligibleAtoms: entry.amount.toString(),
    rewardAtoms: (total === BigInt(0) ? BigInt(0) : (allocated * entry.amount) / total).toString(),
  }));
  const committed = allocations.reduce((sum, entry) => sum + BigInt(entry.rewardAtoms), BigInt(0));
  return Object.freeze({
    schemaVersion: 1 as const,
    rulesVersion: RULES_VERSION,
    executionKind: 'simulated-round-reward-allocation' as const,
    totalEligibleAtoms: total.toString(),
    rawQuantityAtoms: raw.toString(),
    allocatedQuantityAtoms: allocated.toString(),
    capApplied: raw > cap,
    committedQuantityAtoms: committed.toString(),
    unallocatedRemainderAtoms: (allocated - committed).toString(),
    allocations: Object.freeze(allocations),
  });
}
