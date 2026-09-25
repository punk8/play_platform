import { captureJson } from '../mock/values';
import { parseAtoms } from '../../modules/foundation/money';
import { record } from '../../modules/foundation/validation';
import { timeOf, validateBeaconResponse } from '../drand-round-planner';

export class DrandFulfilmentStepError extends Error {
  constructor(public readonly code: 'INVALID_INPUT') {
    super('Fulfilment step input is invalid.');
    this.name = 'DrandFulfilmentStepError';
  }
}

/** What the chain says about one bound round, read by the caller from RoundRandomness. */
export type ChainBinding = Readonly<{ roundKey: string; targetRound: string; fulfilled: boolean }>;
export type BeaconTransport = (targetRound: string) => unknown;
/** Exactly the arguments of RoundRandomness.fulfill, as decimal strings; the submitter owns key, gas and nonce. */
export type FulfilmentRequest = Readonly<{ roundKey: string; targetRound: string; signature: readonly [string, string] }>;
export type FulfilmentSubmitter = (request: FulfilmentRequest) => unknown;
export type StepStatus = 'done' | 'not-due' | 'failed' | 'submitted';
export type StepReason =
  | 'already-fulfilled' | 'target-not-due' | 'transport-failed' | 'invalid-response'
  | 'submit-failed' | 'invalid-receipt' | 'fulfilment-submitted';
export type StepRun = Readonly<{ status: StepStatus; reason: StepReason; fetches: 0 | 1; submits: 0 | 1; txHash: string | null }>;

const INPUT_FIELDS = ['binding', 'nowSeconds'] as const;
const BINDING_FIELDS = ['roundKey', 'targetRound', 'fulfilled'] as const;
const DEPENDENCY_FIELDS = ['transport', 'submit'] as const;
const WORD_32 = /^0x[0-9a-f]{64}$/;

function fail(): never {
  throw new DrandFulfilmentStepError('INVALID_INPUT');
}

function run(status: StepStatus, reason: StepReason, fetches: 0 | 1, submits: 0 | 1, txHash: string | null): StepRun {
  return Object.freeze({ status, reason, fetches, submits, txHash });
}

/** A binding as the chain reports it: a bytes32 key, a positive round, a flag. Exported so the cron handler validates lists the same way. */
export function readBinding(value: unknown): ChainBinding {
  let data: Record<string, unknown>;
  let targetRound: bigint;
  try {
    data = record(value, BINDING_FIELDS, 'chain binding');
    targetRound = parseAtoms(data.targetRound);
  } catch {
    return fail();
  }
  if (Reflect.ownKeys(data).length !== BINDING_FIELDS.length) fail();
  const roundKey = data.roundKey;
  if (typeof roundKey !== 'string' || !WORD_32.test(roundKey)) fail();
  if (targetRound < BigInt(1)) fail();
  if (typeof data.fulfilled !== 'boolean') fail();
  return Object.freeze({ roundKey: roundKey as string, targetRound: targetRound.toString(), fulfilled: data.fulfilled as boolean });
}

/** The beacon's scheduled emission time, from the planner's arithmetic. */
export function dueAtSeconds(targetRound: unknown): string {
  try {
    return timeOf(targetRound);
  } catch {
    return fail();
  }
}

function readInput(input: unknown): Readonly<{ binding: ChainBinding; now: bigint }> {
  try {
    const data = record(captureJson(input).value, INPUT_FIELDS, 'fulfilment step');
    if (Reflect.ownKeys(data).length !== INPUT_FIELDS.length) fail();
    return { binding: readBinding(data.binding), now: parseAtoms(data.nowSeconds) };
  } catch {
    return fail();
  }
}

function readDependencies(value: unknown): Readonly<{ transport: BeaconTransport; submit: FulfilmentSubmitter }> {
  let data: Record<string, unknown>;
  try {
    data = record(value, DEPENDENCY_FIELDS, 'fulfilment dependencies');
  } catch {
    return fail();
  }
  if (Reflect.ownKeys(data).length !== DEPENDENCY_FIELDS.length) fail();
  if (typeof data.transport !== 'function' || typeof data.submit !== 'function') fail();
  return { transport: data.transport as BeaconTransport, submit: data.submit as FulfilmentSubmitter };
}

/**
 * One bounded step for one bound round: at most one fetch and at most one submission. The chain is
 * the state, so nothing is remembered here; a duplicate submission simply reverts with
 * AlreadyFulfilled. Whatever the transport or the submitter throws is reported, never inspected.
 */
export async function runFulfilmentStep(input: unknown, dependencies: unknown): Promise<StepRun> {
  const { binding, now } = readInput(input);
  const { transport, submit } = readDependencies(dependencies);
  if (binding.fulfilled) return run('done', 'already-fulfilled', 0, 0, null);
  if (now < BigInt(dueAtSeconds(binding.targetRound))) return run('not-due', 'target-not-due', 0, 0, null);

  let response: unknown;
  try {
    response = await transport(binding.targetRound);
  } catch {
    return run('failed', 'transport-failed', 1, 0, null);
  }
  let words: readonly [string, string];
  try {
    const beacon = validateBeaconResponse(response, binding.targetRound);
    words = [beacon.sigX, beacon.sigY];
  } catch {
    return run('failed', 'invalid-response', 1, 0, null);
  }

  const request: FulfilmentRequest = Object.freeze({
    roundKey: binding.roundKey, targetRound: binding.targetRound, signature: Object.freeze([words[0], words[1]] as const),
  });
  let receipt: unknown;
  try {
    receipt = await submit(request);
  } catch {
    return run('failed', 'submit-failed', 1, 1, null);
  }
  if (typeof receipt !== 'string' || !WORD_32.test(receipt)) return run('failed', 'invalid-receipt', 1, 1, null);
  return run('submitted', 'fulfilment-submitted', 1, 1, receipt);
}
