import { captureJson } from '../mock/values';
import { parseAtoms } from '../../modules/foundation/money';
import { boolean, identifier, record, revision } from '../../modules/foundation/validation';

type ErrorCode =
  | 'INVALID_SEASON_INPUT' | 'INVALID_SEASON_STATE' | 'UNSUPPORTED_RULES_VERSION'
  | 'RESERVE_EXCEEDS_BUDGET' | 'RESERVE_BELOW_ROUND_CAP' | 'ROUND_ALREADY_CONFIRMED'
  | 'COMMITTED_EXCEEDS_ROUND_CAP' | 'PAYMENT_EXCEEDS_OWED' | 'SEASON_NOT_ENDED'
  | 'FDN_AMOUNT_EXCEEDS_AVAILABLE' | 'BUDGET_INVARIANT_VIOLATED';

const messages: Record<ErrorCode, string> = {
  INVALID_SEASON_INPUT: 'Season budget input is invalid.',
  INVALID_SEASON_STATE: 'Season budget state is invalid.',
  UNSUPPORTED_RULES_VERSION: 'The supplied rules version is not supported.',
  RESERVE_EXCEEDS_BUDGET: 'Reserved rounds cannot exceed the season budget.',
  RESERVE_BELOW_ROUND_CAP: 'The remaining reserve cannot cover this round cap.',
  ROUND_ALREADY_CONFIRMED: 'This round is already confirmed.',
  COMMITTED_EXCEEDS_ROUND_CAP: 'Committed rewards cannot exceed the round cap.',
  PAYMENT_EXCEEDS_OWED: 'A payment cannot exceed the outstanding liability.',
  SEASON_NOT_ENDED: 'Nothing is available before the season ends.',
  FDN_AMOUNT_EXCEEDS_AVAILABLE: 'The transfer exceeds the available remainder.',
  BUDGET_INVARIANT_VIOLATED: 'The operation would break a budget invariant.',
};

export class SeasonBudgetError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'SeasonBudgetError';
  }
}

export const RULES_VERSION = 'playpot-v1.3-20260909';

const OPEN_FIELDS = ['seasonId', 'budgetAtoms', 'reservedAtoms', 'rulesVersion'] as const;
const CONFIRM_FIELDS = ['state', 'roundId', 'roundCapAtoms', 'committedAtoms'] as const;
const PAYMENT_FIELDS = ['state', 'amountAtoms'] as const;
const FAILURE_FIELDS = ['state'] as const;
const FDN_QUERY_FIELDS = ['state', 'seasonEnded'] as const;
const FDN_MOVE_FIELDS = ['state', 'amountAtoms', 'seasonEnded'] as const;
const STATE_FIELDS = [
  'schemaVersion', 'rulesVersion', 'executionKind', 'seasonId', 'budgetAtoms',
  'confirmedAtoms', 'paidAtoms', 'owedAtoms', 'reservedAtoms', 'fdnAtoms', 'confirmedRounds',
] as const;

export type SeasonState = Readonly<{
  schemaVersion: 1;
  rulesVersion: typeof RULES_VERSION;
  executionKind: 'simulated-season-budget';
  seasonId: string;
  /** B: stock actually pre-funded for this season. */
  budgetAtoms: string;
  /** C: everything confirmed to wallets, equal to paid + owed and never reduced by payment. */
  confirmedAtoms: string;
  /** A: successfully delivered. */
  paidAtoms: string;
  /** M: confirmed but still outstanding. */
  owedAtoms: string;
  /** P: caps of rounds that are not yet confirmed. */
  reservedAtoms: string;
  /** F: cumulative amount moved to the foundation; spending it later does not reduce F. */
  fdnAtoms: string;
  confirmedRounds: readonly number[];
}>;

type Amounts = { budget: bigint; confirmed: bigint; paid: bigint; owed: bigint; reserved: bigint; fdn: bigint };

function args(input: unknown, names: readonly string[], label: string): Record<string, unknown> {
  let data: Record<string, unknown>;
  try {
    data = record(captureJson(input).value, names, label);
    if (Reflect.ownKeys(data).length !== names.length) throw new SeasonBudgetError('INVALID_SEASON_INPUT');
  } catch {
    throw new SeasonBudgetError('INVALID_SEASON_INPUT');
  }
  if (data.rulesVersion !== undefined && data.rulesVersion !== RULES_VERSION) {
    throw new SeasonBudgetError('UNSUPPORTED_RULES_VERSION');
  }
  return data;
}

/** States are plain data so they survive storage and transport; they are re-validated on every read. */
function readState(value: unknown): Readonly<{ state: SeasonState; amounts: Amounts }> {
  let data: Record<string, unknown>;
  let amounts: Amounts;
  let seasonId: string;
  let rounds: readonly number[];
  try {
    data = record(value, STATE_FIELDS, 'season state');
    if (Reflect.ownKeys(data).length !== STATE_FIELDS.length) throw new SeasonBudgetError('INVALID_SEASON_STATE');
    if (data.schemaVersion !== 1 || data.executionKind !== 'simulated-season-budget') {
      throw new SeasonBudgetError('INVALID_SEASON_STATE');
    }
    if (data.rulesVersion !== RULES_VERSION) throw new SeasonBudgetError('INVALID_SEASON_STATE');
    seasonId = identifier(data.seasonId, 'seasonId');
    amounts = {
      budget: parseAtoms(data.budgetAtoms), confirmed: parseAtoms(data.confirmedAtoms),
      paid: parseAtoms(data.paidAtoms), owed: parseAtoms(data.owedAtoms),
      reserved: parseAtoms(data.reservedAtoms), fdn: parseAtoms(data.fdnAtoms),
    };
    if (!Array.isArray(data.confirmedRounds)) throw new SeasonBudgetError('INVALID_SEASON_STATE');
    rounds = Object.freeze(data.confirmedRounds.map((id) => revision(id, 'roundId')));
    if (new Set(rounds).size !== rounds.length) throw new SeasonBudgetError('INVALID_SEASON_STATE');
  } catch {
    throw new SeasonBudgetError('INVALID_SEASON_STATE');
  }
  // I1 and I2 hold for every state this module produces, so a state that breaks them was not one.
  if (amounts.confirmed !== amounts.paid + amounts.owed) throw new SeasonBudgetError('INVALID_SEASON_STATE');
  if (amounts.confirmed + amounts.reserved + amounts.fdn > amounts.budget) {
    throw new SeasonBudgetError('INVALID_SEASON_STATE');
  }
  return { state: freeze(seasonId, amounts, rounds), amounts };
}

function freeze(seasonId: string, a: Amounts, rounds: readonly number[]): SeasonState {
  const state: SeasonState = {
    schemaVersion: 1,
    rulesVersion: RULES_VERSION,
    executionKind: 'simulated-season-budget',
    seasonId,
    budgetAtoms: a.budget.toString(),
    confirmedAtoms: a.confirmed.toString(),
    paidAtoms: a.paid.toString(),
    owedAtoms: a.owed.toString(),
    reservedAtoms: a.reserved.toString(),
    fdnAtoms: a.fdn.toString(),
    confirmedRounds: Object.freeze([...rounds]),
  };
  if (state.confirmedAtoms !== (a.paid + a.owed).toString()) throw new SeasonBudgetError('BUDGET_INVARIANT_VIOLATED');
  if (a.confirmed + a.reserved + a.fdn > a.budget) throw new SeasonBudgetError('BUDGET_INVARIANT_VIOLATED');
  return Object.freeze(state);
}

/** Opens a season against stock that must already be pre-funded. */
export function openSeason(input: unknown): SeasonState {
  const data = args(input, OPEN_FIELDS, 'open season');
  let seasonId: string;
  let budget: bigint;
  let reserved: bigint;
  try {
    seasonId = identifier(data.seasonId, 'seasonId');
    budget = parseAtoms(data.budgetAtoms);
    reserved = parseAtoms(data.reservedAtoms);
  } catch {
    throw new SeasonBudgetError('INVALID_SEASON_INPUT');
  }
  if (reserved > budget) throw new SeasonBudgetError('RESERVE_EXCEEDS_BUDGET');
  return freeze(seasonId, { budget, confirmed: BigInt(0), paid: BigInt(0), owed: BigInt(0), reserved, fdn: BigInt(0) }, []);
}

/**
 * Confirms one round's rewards: C grows by what was actually committed, the same amount becomes
 * owed, and the round's whole cap leaves the reserve. Confirming twice is refused rather than
 * repeated, and a reserve too small to cover the cap is a fault to recover from -- never a reason
 * to pay users less.
 */
export function confirmRound(input: unknown): SeasonState {
  const data = args(input, CONFIRM_FIELDS, 'confirm round');
  const { state, amounts } = readState(data.state);
  let roundId: number;
  let cap: bigint;
  let committed: bigint;
  try {
    roundId = revision(data.roundId, 'roundId');
    if (roundId < 1) throw new SeasonBudgetError('INVALID_SEASON_INPUT');
    cap = parseAtoms(data.roundCapAtoms);
    committed = parseAtoms(data.committedAtoms);
  } catch {
    throw new SeasonBudgetError('INVALID_SEASON_INPUT');
  }
  if (state.confirmedRounds.includes(roundId)) throw new SeasonBudgetError('ROUND_ALREADY_CONFIRMED');
  if (committed > cap) throw new SeasonBudgetError('COMMITTED_EXCEEDS_ROUND_CAP');
  // B - C - F >= P >= D_r, asserted before anything changes.
  if (amounts.reserved < cap) throw new SeasonBudgetError('RESERVE_BELOW_ROUND_CAP');
  if (amounts.budget - amounts.confirmed - amounts.fdn < amounts.reserved) {
    throw new SeasonBudgetError('BUDGET_INVARIANT_VIOLATED');
  }
  return freeze(state.seasonId, {
    ...amounts,
    confirmed: amounts.confirmed + committed,
    owed: amounts.owed + committed,
    reserved: amounts.reserved - cap,
  }, [...state.confirmedRounds, roundId]);
}

/** A successful delivery moves value from owed to paid. C, P and F never move here. */
export function recordPayment(input: unknown): SeasonState {
  const data = args(input, PAYMENT_FIELDS, 'record payment');
  const { state, amounts } = readState(data.state);
  let amount: bigint;
  try {
    amount = parseAtoms(data.amountAtoms);
  } catch {
    throw new SeasonBudgetError('INVALID_SEASON_INPUT');
  }
  if (amount > amounts.owed) throw new SeasonBudgetError('PAYMENT_EXCEEDS_OWED');
  return freeze(state.seasonId, { ...amounts, paid: amounts.paid + amount, owed: amounts.owed - amount },
    state.confirmedRounds);
}

/**
 * A failed delivery changes nothing. Stated explicitly so a caller cannot quietly drop a wallet
 * from the owed list to make a batch look complete.
 */
export function recordPaymentFailure(input: unknown): SeasonState {
  const data = args(input, FAILURE_FIELDS, 'record payment failure');
  const { state, amounts } = readState(data.state);
  return freeze(state.seasonId, amounts, state.confirmedRounds);
}

/** B - C - P - F once the season has ended, and zero before that. */
export function fdnAvailable(input: unknown): string {
  const data = args(input, FDN_QUERY_FIELDS, 'fdn available');
  const { amounts } = readState(data.state);
  let ended: boolean;
  try {
    ended = boolean(data.seasonEnded, 'seasonEnded');
  } catch {
    throw new SeasonBudgetError('INVALID_SEASON_INPUT');
  }
  if (!ended) return '0';
  const available = amounts.budget - amounts.confirmed - amounts.reserved - amounts.fdn;
  return (available > BigInt(0) ? available : BigInt(0)).toString();
}

/** Moves part of the remainder to the foundation. Rounds still reserved keep their caps. */
export function transferToFdn(input: unknown): SeasonState {
  const data = args(input, FDN_MOVE_FIELDS, 'transfer to fdn');
  const { state, amounts } = readState(data.state);
  let amount: bigint;
  let ended: boolean;
  try {
    amount = parseAtoms(data.amountAtoms);
    ended = boolean(data.seasonEnded, 'seasonEnded');
  } catch {
    throw new SeasonBudgetError('INVALID_SEASON_INPUT');
  }
  if (!ended) throw new SeasonBudgetError('SEASON_NOT_ENDED');
  const available = amounts.budget - amounts.confirmed - amounts.reserved - amounts.fdn;
  if (amount > available) throw new SeasonBudgetError('FDN_AMOUNT_EXCEEDS_AVAILABLE');
  return freeze(state.seasonId, { ...amounts, fdn: amounts.fdn + amount }, state.confirmedRounds);
}

/** Read-only check that held stock still covers everything owed plus every reserved round. */
export function custodySufficient(input: unknown): boolean {
  const { amounts } = readState(captureJson(input).value);
  return amounts.budget - amounts.paid - amounts.fdn >= (amounts.confirmed - amounts.paid) + amounts.reserved;
}
