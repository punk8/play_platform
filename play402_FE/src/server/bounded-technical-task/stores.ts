import {
  copyResult, copyState, createTechnicalTaskBinding, expectedReceipt, fields,
  matchingBinding, validateReceipt,
} from './config';
import { fail, failureInfo } from './errors';
import type {
  CheckpointReadResult, CheckpointRecordResult, EffectEnsureResult, EffectObserveResult,
  TechnicalTaskBinding, TechnicalTaskCheckpointPort, TechnicalTaskCheckpointState,
  TechnicalTaskEffectPort, TechnicalTaskEffectState, TechnicalTaskReceipt,
} from './types';

type Operation = 'read' | 'record-completion' | 'observe' | 'ensure-receipt';
type Phase = 'before-operation' | 'after-commit';
type Slot = 'completion' | 'receipt';
type State = TechnicalTaskCheckpointState | TechnicalTaskEffectState;
type PortResult = CheckpointReadResult | CheckpointRecordResult | EffectObserveResult | EffectEnsureResult;
type Fault = Readonly<{ operation: Operation; phase: Phase }>;

function stateReceipt(state: State, slot: Slot): TechnicalTaskReceipt | null {
  return slot === 'completion'
    ? (state as TechnicalTaskCheckpointState).completion
    : (state as TechnicalTaskEffectState).receipt;
}

function validateState(input: unknown, binding: TechnicalTaskBinding, slot: Slot): State {
  try {
    const copied = copyState<unknown>(input, binding.config.limits.maxStateBytes);
    const data = fields(copied, ['schemaVersion', 'bindingDigest', 'workId', slot]);
    if (data.schemaVersion !== 1 || data.bindingDigest !== binding.digest || data.workId !== binding.workId) {
      return fail('rejected', 'invalid-state');
    }
    const receipt = data[slot] === null ? null : validateReceipt(data[slot], binding);
    return copyState<State>({ schemaVersion: 1, bindingDigest: binding.digest,
      workId: binding.workId, [slot]: receipt }, binding.config.limits.maxStateBytes);
  } catch (error) {
    if (failureInfo(error)?.reason === 'capacity') return fail('rejected', 'capacity');
    return fail('rejected', 'invalid-state');
  }
}

/** One synchronous atomic cell; no callback, await, queue, or cross-store transaction. */
class MemoryTaskCell {
  readonly #binding: TechnicalTaskBinding;
  readonly #slot: Slot;
  #state: State;
  #fault: Fault | undefined;

  constructor(config: unknown, slot: Slot) {
    this.#slot = slot;
    try {
      this.#binding = createTechnicalTaskBinding(config);
      this.#state = validateState({ schemaVersion: 1, bindingDigest: this.#binding.digest,
        workId: this.#binding.workId, [slot]: null }, this.#binding, slot);
    } catch { throw new Error('Invalid technical task store configuration.'); }
  }

  snapshot(): State {
    return validateState(this.#state, this.#binding, this.#slot);
  }

  failNext(operation: unknown, phase: unknown): void {
    const permitted = this.#slot === 'completion'
      ? operation === 'read' || operation === 'record-completion'
      : operation === 'observe' || operation === 'ensure-receipt';
    const mutating = operation === 'record-completion' || operation === 'ensure-receipt';
    if (!permitted || (phase !== 'before-operation' && phase !== 'after-commit') ||
        (!mutating && phase === 'after-commit') || this.#fault !== undefined) {
      throw new Error('Invalid technical task fault configuration.');
    }
    this.#fault = Object.freeze({ operation: operation as Operation, phase });
  }

  operate(binding: unknown, operation: Operation, receiptInput?: unknown): PortResult {
    const mutating = operation === 'record-completion' || operation === 'ensure-receipt';
    let stateStarted = false, assigned = false;
    try {
      matchingBinding(binding, this.#binding);
      const argument = operation === 'record-completion'
        ? validateReceipt(receiptInput, this.#binding) : undefined;
      const fault = this.#fault?.operation === operation ? this.#fault : undefined;
      if (fault) this.#fault = undefined;
      stateStarted = true;

      const current = validateState(this.#state, this.#binding, this.#slot);
      const currentReceipt = stateReceipt(current, this.#slot);
      const receipt = currentReceipt ?? (mutating ? argument ?? expectedReceipt(this.#binding) : null);
      const changed = mutating && currentReceipt === null;
      const candidate = changed
        ? validateState({ schemaVersion: 1, bindingDigest: this.#binding.digest,
          workId: this.#binding.workId, [this.#slot]: receipt }, this.#binding, this.#slot)
        : undefined;
      const shared = { bindingDigest: this.#binding.digest, workId: this.#binding.workId };
      let result: PortResult;
      switch (operation) {
        case 'read':
          result = currentReceipt === null ? { ...shared, status: 'empty' }
            : { ...shared, status: 'completed', receipt: currentReceipt };
          break;
        case 'observe':
          result = currentReceipt === null ? { ...shared, status: 'absent', observationRevision: 0 }
            : { ...shared, status: 'present', observationRevision: 1, receipt: currentReceipt };
          break;
        case 'ensure-receipt':
          result = { ...shared, status: changed ? 'inserted' : 'already-present', receipt: receipt! };
          break;
        case 'record-completion':
          result = { ...shared, status: changed ? 'recorded' : 'already-recorded', receipt: receipt! };
          break;
      }
      // Both copies are complete before assignment; the response never shares the committed cell.
      const detachedResult = copyResult<PortResult>(result);
      if (fault?.phase === 'before-operation') {
        return mutating ? fail('not-written', 'storage-failure') : fail('unavailable', 'storage-unavailable');
      }
      if (candidate !== undefined) {
        this.#state = candidate;
        assigned = true;
      }
      if (fault?.phase === 'after-commit') {
        return assigned ? fail('outcome-unknown', 'commit-unconfirmed') : fail('unavailable', 'storage-unavailable');
      }
      return detachedResult;
    } catch (error) {
      const known = failureInfo(error);
      if (known) {
        if (stateStarted && mutating && !assigned && known.kind === 'rejected' && known.reason === 'capacity') {
          return fail('not-written', 'capacity');
        }
        throw error;
      }
      return assigned ? fail('outcome-unknown', 'commit-unconfirmed') : fail('rejected', 'invalid-state');
    }
  }
}

export class MemoryTechnicalTaskCheckpointStore implements TechnicalTaskCheckpointPort {
  readonly #cell: MemoryTaskCell;

  constructor(config: unknown) { this.#cell = new MemoryTaskCell(config, 'completion'); }

  snapshot(): TechnicalTaskCheckpointState {
    return this.#cell.snapshot() as TechnicalTaskCheckpointState;
  }

  failNext(operation: 'read' | 'record-completion', phase: Phase): void {
    this.#cell.failNext(operation, phase);
  }

  async read(binding: TechnicalTaskBinding): Promise<CheckpointReadResult> {
    return this.#cell.operate(binding, 'read') as CheckpointReadResult;
  }

  async recordCompletion(binding: TechnicalTaskBinding, receipt: TechnicalTaskReceipt): Promise<CheckpointRecordResult> {
    return this.#cell.operate(binding, 'record-completion', receipt) as CheckpointRecordResult;
  }
}

export class MemoryTechnicalTaskEffectStore implements TechnicalTaskEffectPort {
  readonly #cell: MemoryTaskCell;

  constructor(config: unknown) { this.#cell = new MemoryTaskCell(config, 'receipt'); }

  snapshot(): TechnicalTaskEffectState {
    return this.#cell.snapshot() as TechnicalTaskEffectState;
  }

  failNext(operation: 'observe' | 'ensure-receipt', phase: Phase): void {
    this.#cell.failNext(operation, phase);
  }

  async observe(binding: TechnicalTaskBinding): Promise<EffectObserveResult> {
    return this.#cell.operate(binding, 'observe') as EffectObserveResult;
  }

  async ensureReceipt(binding: TechnicalTaskBinding): Promise<EffectEnsureResult> {
    return this.#cell.operate(binding, 'ensure-receipt') as EffectEnsureResult;
  }
}
