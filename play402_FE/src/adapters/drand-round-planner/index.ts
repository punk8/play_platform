import { captureJson } from '../mock/values';
import { parseAtoms } from '../../modules/foundation/money';
import { record } from '../../modules/foundation/validation';

type ErrorCode = 'INVALID_PLANNER_INPUT' | 'BEFORE_GENESIS' | 'ROUND_MISMATCH';
const messages: Record<ErrorCode, string> = {
  INVALID_PLANNER_INPUT: 'Drand planner input is invalid.',
  BEFORE_GENESIS: 'The timestamp precedes the beacon chain genesis.',
  ROUND_MISMATCH: 'The beacon round does not match the expected round.',
};

export class DrandPlannerError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'DrandPlannerError';
  }
}

/** League of Entropy `evmnet`: bls-bn254-unchained-on-g1, a 3 second period from the genesis below. */
export const BEACON_ID = 'evmnet';
export const CHAIN_HASH = '04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3';
const GENESIS_TIME = BigInt(1727521075);
const PERIOD = BigInt(3);
const SIGNATURE_HEX_LENGTH = 128;
const PLAN_FIELDS = ['freezeTimestampSeconds', 'marginRounds'] as const;
const BEACON_FIELDS = ['round', 'signature'] as const;

export type TargetPlan = Readonly<{
  schemaVersion: 1;
  beaconId: typeof BEACON_ID;
  executionKind: 'simulated-drand-target-plan';
  freezeTimestampSeconds: string;
  marginRounds: number;
  currentRound: string;
  targetRound: string;
  targetTime: string;
}>;

export type NormalisedBeacon = Readonly<{
  schemaVersion: 1;
  beaconId: typeof BEACON_ID;
  round: string;
  sigX: string;
  sigY: string;
}>;

function invalid(code: ErrorCode = 'INVALID_PLANNER_INPUT'): never {
  throw new DrandPlannerError(code);
}

/** Canonical unsigned decimal string only; the same wire rule the money helpers use. */
function unsigned(value: unknown): bigint {
  try {
    return parseAtoms(captureJson(value).value);
  } catch {
    return invalid();
  }
}

/** The round current at `timestampSeconds`, or "0" before genesis. Same arithmetic as the Solidity library. */
export function roundAt(timestampSeconds: unknown): string {
  const t = unsigned(timestampSeconds);
  if (t < GENESIS_TIME) return '0';
  return ((t - GENESIS_TIME) / PERIOD + BigInt(1)).toString();
}

/** Scheduled emission time of `round` (>= 1). */
export function timeOf(round: unknown): string {
  const r = unsigned(round);
  if (r < BigInt(1)) invalid();
  return (GENESIS_TIME + (r - BigInt(1)) * PERIOD).toString();
}

/**
 * Chooses the beacon round a freeze should bind to: the round current at the freeze clock plus a
 * caller-supplied lead. The lead is not defaulted here; it is deployment configuration that must
 * absorb sequencing delay and clock skew so the target beacon does not yet exist when the binding
 * lands. This function reads no clock: the freeze timestamp is an input.
 */
export function planTarget(input: unknown): TargetPlan {
  let data: Record<string, unknown>;
  try {
    data = record(captureJson(input).value, PLAN_FIELDS, 'target plan');
    if (Reflect.ownKeys(data).length !== PLAN_FIELDS.length) invalid();
  } catch {
    return invalid();
  }
  const margin = data.marginRounds;
  if (typeof margin !== 'number' || !Number.isSafeInteger(margin) || margin < 1) invalid();
  const freeze = unsigned(data.freezeTimestampSeconds);
  if (freeze < GENESIS_TIME) invalid('BEFORE_GENESIS');
  const current = (freeze - GENESIS_TIME) / PERIOD + BigInt(1);
  const target = current + BigInt(margin as number);
  return Object.freeze({
    schemaVersion: 1 as const,
    beaconId: BEACON_ID,
    executionKind: 'simulated-drand-target-plan' as const,
    freezeTimestampSeconds: freeze.toString(),
    marginRounds: margin as number,
    currentRound: current.toString(),
    targetRound: target.toString(),
    targetTime: (GENESIS_TIME + (target - BigInt(1)) * PERIOD).toString(),
  });
}

/**
 * Checks a drand v2 beacon response against the round that was bound, and splits its 64-byte
 * signature into the two field elements the contract takes. No cryptography happens here: the
 * signature is verified on chain, which is the point of the whole design.
 */
export function validateBeaconResponse(response: unknown, expectedRound: unknown): NormalisedBeacon {
  const expected = unsigned(expectedRound);
  if (expected < BigInt(1)) invalid();
  let data: Record<string, unknown>;
  try {
    data = record(captureJson(response).value, BEACON_FIELDS, 'beacon response');
    if (Reflect.ownKeys(data).length !== BEACON_FIELDS.length) invalid();
  } catch {
    return invalid();
  }
  const round = data.round;
  if (typeof round !== 'number' || !Number.isSafeInteger(round) || round < 1) invalid();
  const signature = data.signature;
  if (typeof signature !== 'string' || signature.length !== SIGNATURE_HEX_LENGTH || !/^[0-9a-f]+$/.test(signature)) invalid();
  if (BigInt(round as number) !== expected) invalid('ROUND_MISMATCH');
  const x = BigInt(`0x${(signature as string).slice(0, 64)}`);
  const y = BigInt(`0x${(signature as string).slice(64)}`);
  return Object.freeze({
    schemaVersion: 1 as const,
    beaconId: BEACON_ID,
    round: expected.toString(),
    sigX: x.toString(),
    sigY: y.toString(),
  });
}
