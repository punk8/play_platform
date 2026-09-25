/**
 * Treasury accounting for one platform epoch (V0.4 p16):
 *
 *   F_new       = max(0, C + R - O - L_loss - Q_buffer)
 *   F_available = max(0, C + R + H - O - L_loss - Q_buffer)
 *   budget_x    = floor(F_available * bps_x / 10000), sum of bps <= 10000, remainder unallocated
 *
 * Pure integer arithmetic on decimal strings. Nothing here knows about balances, chains or clocks.
 */

export type LedgerErrorCode = 'INVALID_LEDGER_INPUT' | 'INVALID_LEDGER_POLICY';

const MESSAGES: Record<LedgerErrorCode, string> = {
  INVALID_LEDGER_INPUT: 'Ledger input is invalid.',
  INVALID_LEDGER_POLICY: 'The allocation policy exceeds one hundred percent.',
};

export class PlatformLedgerError extends Error {
  constructor(public readonly code: LedgerErrorCode) {
    super(MESSAGES[code]);
    this.name = 'PlatformLedgerError';
  }
}

const BPS = BigInt(10000);
const ZERO = BigInt(0);
const FIELDS = ['epochId', 'contributionsAtoms', 'realizedNetAtoms', 'costsAtoms', 'unrecoveredLossAtoms', 'reserveTopUpAtoms', 'approvedRetainedAtoms', 'policy'] as const;
const POLICY_FIELDS = ['retainedBps', 'buybackBps', 'polBps', 'growthBps', 'partnerBps'] as const;
const UNSIGNED = /^(0|[1-9][0-9]*)$/;
const SIGNED = /^-?(0|[1-9][0-9]*)$/;

export type AllocationPolicy = Readonly<{ retainedBps: number; buybackBps: number; polBps: number; growthBps: number; partnerBps: number }>;

export type EpochLedgerInput = Readonly<{
  epochId: number;
  contributionsAtoms: string;
  realizedNetAtoms: string;
  costsAtoms: string;
  unrecoveredLossAtoms: string;
  reserveTopUpAtoms: string;
  approvedRetainedAtoms: string;
  policy: AllocationPolicy;
}>;

export type Budgets = Readonly<{ retainedAtoms: string; buybackAtoms: string; polAtoms: string; growthAtoms: string; partnerAtoms: string }>;

export type EpochLedger = Readonly<{
  epochId: number;
  contributionsAtoms: string;
  realizedNetAtoms: string;
  costsAtoms: string;
  unrecoveredLossAtoms: string;
  reserveTopUpAtoms: string;
  approvedRetainedAtoms: string;
  fNewAtoms: string;
  fAvailableAtoms: string;
  budgets: Budgets;
  unallocatedAtoms: string;
  policy: AllocationPolicy;
}>;

export type LedgerSeries = Readonly<{
  epochs: readonly EpochLedger[];
  totals: Readonly<{ contributionsAtoms: string; fNewAtoms: string; fAvailableAtoms: string; budgets: Budgets; unallocatedAtoms: string }>;
}>;

function fail(code: LedgerErrorCode): never {
  throw new PlatformLedgerError(code);
}

function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail('INVALID_LEDGER_INPUT');
  const keys = Object.keys(value);
  if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) return fail('INVALID_LEDGER_INPUT');
  return value as Record<string, unknown>;
}

function unsigned(value: unknown): bigint {
  if (typeof value !== 'string' || !UNSIGNED.test(value)) return fail('INVALID_LEDGER_INPUT');
  return BigInt(value);
}

function signed(value: unknown): bigint {
  if (typeof value !== 'string' || !SIGNED.test(value) || value === '-0') return fail('INVALID_LEDGER_INPUT');
  return BigInt(value);
}

function bps(value: unknown): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 10000) return fail('INVALID_LEDGER_INPUT');
  return BigInt(value);
}

function max0(value: bigint): bigint {
  return value < ZERO ? ZERO : value;
}

export function epochLedger(input: unknown): EpochLedger {
  const data = record(input, FIELDS);
  const epochId = data.epochId;
  if (typeof epochId !== 'number' || !Number.isSafeInteger(epochId) || epochId < 1) fail('INVALID_LEDGER_INPUT');
  const c = unsigned(data.contributionsAtoms);
  const r = signed(data.realizedNetAtoms);
  const o = unsigned(data.costsAtoms);
  const loss = unsigned(data.unrecoveredLossAtoms);
  const buffer = unsigned(data.reserveTopUpAtoms);
  const h = unsigned(data.approvedRetainedAtoms);
  const policyData = record(data.policy, POLICY_FIELDS);
  const shares = POLICY_FIELDS.map(field => bps(policyData[field]));
  if (shares.reduce((sum, value) => sum + value, ZERO) > BPS) fail('INVALID_LEDGER_POLICY');
  const fNew = max0(c + r - o - loss - buffer);
  const fAvailable = max0(c + r + h - o - loss - buffer);
  const amounts = shares.map(share => (fAvailable * share) / BPS);
  const allocated = amounts.reduce((sum, value) => sum + value, ZERO);
  return Object.freeze({
    epochId: epochId as number,
    contributionsAtoms: c.toString(),
    realizedNetAtoms: r.toString(),
    costsAtoms: o.toString(),
    unrecoveredLossAtoms: loss.toString(),
    reserveTopUpAtoms: buffer.toString(),
    approvedRetainedAtoms: h.toString(),
    fNewAtoms: fNew.toString(),
    fAvailableAtoms: fAvailable.toString(),
    budgets: Object.freeze({
      retainedAtoms: amounts[0].toString(),
      buybackAtoms: amounts[1].toString(),
      polAtoms: amounts[2].toString(),
      growthAtoms: amounts[3].toString(),
      partnerAtoms: amounts[4].toString(),
    }),
    unallocatedAtoms: (fAvailable - allocated).toString(),
    policy: Object.freeze({
      retainedBps: Number(shares[0]),
      buybackBps: Number(shares[1]),
      polBps: Number(shares[2]),
      growthBps: Number(shares[3]),
      partnerBps: Number(shares[4]),
    }),
  });
}

/** Epoch ledgers in ascending epoch order with column totals; duplicate epochs are rejected. */
export function ledgerSeries(inputs: unknown): LedgerSeries {
  if (!Array.isArray(inputs)) fail('INVALID_LEDGER_INPUT');
  const epochs = (inputs as unknown[]).map(item => epochLedger(item)).sort((a, b) => a.epochId - b.epochId);
  for (let i = 1; i < epochs.length; i++) if (epochs[i].epochId === epochs[i - 1].epochId) fail('INVALID_LEDGER_INPUT');
  const sum = (pick: (row: EpochLedger) => string) => epochs.reduce((total, row) => total + BigInt(pick(row)), ZERO).toString();
  return Object.freeze({
    epochs: Object.freeze(epochs),
    totals: Object.freeze({
      contributionsAtoms: sum(row => row.contributionsAtoms),
      fNewAtoms: sum(row => row.fNewAtoms),
      fAvailableAtoms: sum(row => row.fAvailableAtoms),
      budgets: Object.freeze({
        retainedAtoms: sum(row => row.budgets.retainedAtoms),
        buybackAtoms: sum(row => row.budgets.buybackAtoms),
        polAtoms: sum(row => row.budgets.polAtoms),
        growthAtoms: sum(row => row.budgets.growthAtoms),
        partnerAtoms: sum(row => row.budgets.partnerAtoms),
      }),
      unallocatedAtoms: sum(row => row.unallocatedAtoms),
    }),
  });
}
