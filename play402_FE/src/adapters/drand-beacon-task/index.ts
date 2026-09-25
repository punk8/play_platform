import { captureJson } from '../mock/values';
import { parseAtoms } from '../../modules/foundation/money';
import { record } from '../../modules/foundation/validation';
import { DrandDrawRehearsalError, fixResult, readSceneState, receiveBeacon, type SceneState } from '../drand-draw-rehearsal';

export class DrandBeaconTaskError extends Error {
  constructor(public readonly code: 'INVALID_INPUT') {
    super('Beacon task input is invalid.');
    this.name = 'DrandBeaconTaskError';
  }
}

/** Supplied by the caller. Receives the decimal target round; whatever it returns is validated by the scene. */
export type BeaconTransport = (targetRound: string) => unknown;

export type TaskStatus = 'idle' | 'not-due' | 'recorded' | 'failed' | 'fixed' | 'done';
export type TaskReason =
  | 'scene-not-bound' | 'target-not-due' | 'beacon-recorded' | 'transport-failed'
  | 'invalid-response' | 'result-fixed' | 'result-already-fixed';
export type TaskRun = Readonly<{ status: TaskStatus; reason: TaskReason; fetches: 0 | 1; state: SceneState }>;

const FIELDS = ['state', 'nowSeconds'] as const;

function run(status: TaskStatus, reason: TaskReason, fetches: 0 | 1, state: SceneState): TaskRun {
  return Object.freeze({ status, reason, fetches, state });
}

/**
 * One bounded step: at most one transport call and at most one scene transition per invocation.
 * The clock is an input, the transport is injected, and nothing here waits, repeats or defers;
 * when to call again is the caller's decision. A transport error is reported, never inspected.
 */
export async function runBeaconTask(input: unknown, transport: BeaconTransport): Promise<TaskRun> {
  let data: Record<string, unknown>;
  let now: bigint;
  try {
    data = record(captureJson(input).value, FIELDS, 'beacon task');
    if (Reflect.ownKeys(data).length !== FIELDS.length) throw new DrandBeaconTaskError('INVALID_INPUT');
    now = parseAtoms(data.nowSeconds);
  } catch {
    throw new DrandBeaconTaskError('INVALID_INPUT');
  }
  if (typeof transport !== 'function') throw new DrandBeaconTaskError('INVALID_INPUT');
  const state = readSceneState(data.state);

  if (state.phase === 'open') return run('idle', 'scene-not-bound', 0, state);
  if (state.phase === 'result-fixed') return run('done', 'result-already-fixed', 0, state);
  if (state.phase === 'beacon-received') return run('fixed', 'result-fixed', 0, fixResult({ state }).state);

  const request = state.request!;
  if (now < BigInt(request.targetTime)) return run('not-due', 'target-not-due', 0, state);
  let response: unknown;
  try {
    response = await transport(request.targetRound);
  } catch {
    return run('failed', 'transport-failed', 1, state);
  }
  try {
    return run('recorded', 'beacon-recorded', 1, receiveBeacon({ state, response }).state);
  } catch (error) {
    if (error instanceof DrandDrawRehearsalError && (error.code === 'INVALID_INPUT' || error.code === 'ROUND_MISMATCH')) {
      return run('failed', 'invalid-response', 1, state);
    }
    throw error;
  }
}
