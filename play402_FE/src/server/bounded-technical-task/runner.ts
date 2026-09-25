import { copyResult, createTechnicalTaskBinding, fields, parseInvocation, validateReceipt } from './config';
import { failureInfo } from './errors';
import type { TechnicalTaskBinding, TechnicalTaskCheckpointPort, TechnicalTaskEffectPort,
  TechnicalTaskReceipt, TechnicalTaskRequest, TechnicalTaskResult, TechnicalTaskReason, TechnicalTaskStatus } from './types';

type Operation = 'read' | 'observe' | 'ensure-receipt' | 'record-completion';
type Outcome = Readonly<{ status: TechnicalTaskStatus; reason: TechnicalTaskReason }>;
const mutates = (operation: Operation) => operation === 'ensure-receipt' || operation === 'record-completion';
const isEffect = (operation: Operation) => operation === 'observe' || operation === 'ensure-receipt';

function consumeInvalidClockPromise(value: unknown) {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    try { Promise.prototype.then.call(value, undefined, () => undefined); }
    catch {
      // Best effort for an ordinary mistaken Promise, not a sandbox for tampered constructor/species hooks.
      // Never mutate caller objects or global rejection handling to force a handler attachment.
    }
  }
}

/** One finite invocation over trusted ports. It never registers background work. */
export class BoundedTechnicalTaskRunner {
  readonly #binding: TechnicalTaskBinding;
  readonly #clock: () => unknown;
  readonly #read: (binding: TechnicalTaskBinding) => Promise<unknown>;
  readonly #observe: (binding: TechnicalTaskBinding) => Promise<unknown>;
  readonly #ensure: (binding: TechnicalTaskBinding) => Promise<unknown>;
  readonly #record: (binding: TechnicalTaskBinding, receipt: TechnicalTaskReceipt) => Promise<unknown>;

  constructor(checkpoint: TechnicalTaskCheckpointPort, effect: TechnicalTaskEffectPort,
    config: unknown, monotonicClock: () => unknown) {
    try {
      this.#binding = createTechnicalTaskBinding(config);
      const read = checkpoint.read, observe = effect.observe, ensure = effect.ensureReceipt, record = checkpoint.recordCompletion;
      if ([read, observe, ensure, record, monotonicClock].some(method => typeof method !== 'function')) throw new Error();
      this.#clock = monotonicClock;
      // Capture methods once; trusted method execution occurs only inside an explicit call.
      this.#read = binding => Reflect.apply(read, checkpoint, [binding]);
      this.#observe = binding => Reflect.apply(observe, effect, [binding]);
      this.#ensure = binding => Reflect.apply(ensure, effect, [binding]);
      this.#record = (binding, receipt) => Reflect.apply(record, checkpoint, [binding, receipt]);
    } catch { throw new Error('Invalid technical task runner configuration.'); }
  }

  invoke(context: unknown, request: unknown): Promise<TechnicalTaskResult> {
    return this.#run(false, context, request);
  }

  observe(context: unknown, request: unknown): Promise<TechnicalTaskResult> {
    return this.#run(true, context, request);
  }

  async #run(observeOnly: boolean, context: unknown, request: unknown): Promise<TechnicalTaskResult> {
    const binding = this.#binding;
    let parsed: TechnicalTaskRequest | undefined;
    let effect: 0 | 1 | null = null;
    let checkpoint: 'unstarted' | 'completed' | 'unknown' = 'unknown';
    let receipt: TechnicalTaskReceipt | null = null;
    let portCalls = 0, applyCalls = 0, elapsedMs: number | null = null;
    let started: number | undefined, previous: number | undefined;
    let terminal: Outcome | undefined;

    function finish(status: TechnicalTaskStatus, reason: TechnicalTaskReason): TechnicalTaskResult {
      return copyResult({ schemaVersion: 1, executionKind: 'simulated-bounded-task',
        requestId: parsed?.requestId ?? null, deliveryId: parsed?.deliveryId ?? null, workId: parsed?.workId ?? null,
        status, reason, progress: { confirmedEffect: effect, checkpoint,
          remainingEffects: effect === null ? null : effect === 1 ? 0 : 1 },
        usage: { portCalls, applyCalls, elapsedMs }, receipt });
    }

    const clock = () => {
      try {
        const value = this.#clock();
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 ||
            (previous !== undefined && value < previous)) {
          consumeInvalidClockPromise(value);
          elapsedMs = null;
          return false;
        }
        started ??= value;
        previous = value;
        elapsedMs = value - started;
        return true;
      } catch { elapsedMs = null; return false; }
    };

    function invalidate(operation: Operation) {
      if (isEffect(operation)) { effect = null; receipt = null; }
      else checkpoint = 'unknown';
    }

    function failure(operation: Operation, error: unknown): Outcome {
      const known = failureInfo(error);
      if (known?.kind === 'rejected') {
        if (known.reason === 'binding-mismatch' || known.reason === 'invalid-input') {
          return { status: 'needs-attention', reason: known.reason };
        }
        if (known.reason === 'capacity') return { status: 'recoverable', reason: 'capacity' };
        if (known.reason === 'invalid-state') {
          invalidate(operation);
          return { status: 'needs-attention', reason: 'invalid-port-evidence' };
        }
      }
      if (mutates(operation) && known?.kind === 'not-written' &&
          (known.reason === 'capacity' || known.reason === 'storage-failure')) {
        return { status: 'recoverable', reason: known.reason === 'capacity' ? 'capacity' : 'write-not-applied' };
      }
      invalidate(operation);
      if (!mutates(operation) || (known?.kind === 'unavailable' && known.reason === 'storage-unavailable')) {
        return { status: 'unknown', reason: isEffect(operation) ? 'effect-unavailable' : 'checkpoint-unavailable' };
      }
      // Unknown exceptions and impossible private pairs cannot claim a failed write.
      return { status: 'unknown', reason: isEffect(operation) ? 'effect-outcome-unknown' : 'checkpoint-outcome-unknown' };
    }

    function success(operation: Operation, value: unknown) {
      const data = copyResult<Record<string, unknown>>(value);
      if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      const status = data.status;
      let hasReceipt: boolean;
      switch (operation) {
        case 'read':
          if (status !== 'empty' && status !== 'completed') throw new Error();
          hasReceipt = status === 'completed';
          break;
        case 'observe':
          if (status !== 'absent' && status !== 'present') throw new Error();
          hasReceipt = status === 'present';
          if (data.observationRevision !== (hasReceipt ? 1 : 0)) throw new Error();
          break;
        case 'ensure-receipt':
          if (status !== 'inserted' && status !== 'already-present') throw new Error();
          hasReceipt = true;
          break;
        case 'record-completion':
          if (status !== 'recorded' && status !== 'already-recorded') throw new Error();
          hasReceipt = true;
      }
      fields(data, ['status', 'bindingDigest', 'workId', ...(hasReceipt ? ['receipt'] : []),
        ...(operation === 'observe' ? ['observationRevision'] : [])]);
      if (data.bindingDigest !== binding.digest || data.workId !== binding.workId) throw new Error();
      const checked = hasReceipt ? validateReceipt(data.receipt, binding) : null;
      // All fields are verified before replacing any evidence from this invocation.
      if (isEffect(operation)) { effect = checked === null ? 0 : 1; receipt = checked; }
      else checkpoint = checked === null ? 'unstarted' : 'completed';
    }

    const perform = async (operation: Operation) => {
      if (!clock()) { terminal = { status: 'needs-attention', reason: 'clock-invalid' }; return; }
      const budget = parsed!.budget;
      if (portCalls >= budget.maxPortCalls || elapsedMs! >= budget.maxElapsedMs ||
          (operation === 'ensure-receipt' && applyCalls >= budget.maxApplyCalls)) {
        terminal = { status: 'recoverable', reason: 'budget-exhausted' };
        return;
      }
      portCalls++;
      if (operation === 'ensure-receipt') applyCalls++;
      let returned: unknown;
      let failed = false;
      try {
        switch (operation) {
          case 'read': returned = await this.#read(binding); break;
          case 'observe': returned = await this.#observe(binding); break;
          case 'ensure-receipt': returned = await this.#ensure(binding); break;
          case 'record-completion': returned = await this.#record(binding, receipt!); break;
        }
      } catch (error) { failed = true; terminal = failure(operation, error); }
      if (!failed) {
        try { success(operation, returned); }
        catch {
          invalidate(operation);
          terminal = { status: 'needs-attention', reason: 'invalid-port-evidence' };
        }
      }
      // Always classify the settled operation before a possibly invalid clock reading.
      if (!clock() && terminal === undefined) terminal = { status: 'needs-attention', reason: 'clock-invalid' };
    };

    try { parsed = parseInvocation(context, request, binding); }
    catch (error) {
      return finish('needs-attention', failureInfo(error)?.reason === 'binding-mismatch' ? 'context-rejected' : 'invalid-input');
    }
    if (!clock()) return finish('needs-attention', 'clock-invalid');
    const stoppedResult = () => terminal === undefined ? undefined : finish(terminal.status, terminal.reason);
    await perform('read');
    let stopped = stoppedResult();
    if (stopped) return stopped;
    await perform('observe');
    stopped = stoppedResult();
    if (stopped) return stopped;
    // Helper closures update these facts; read their values after each awaited boundary.
    const facts = () => ({ checkpoint, effect });
    if (facts().checkpoint === 'completed') {
      return facts().effect === 1 ? finish('completed', 'receipt-and-checkpoint-confirmed')
        : finish('needs-attention', 'inconsistent-stores');
    }
    if (observeOnly) return facts().effect === 1 ? finish('recoverable', 'checkpoint-pending') : finish('recoverable', 'work-not-started');
    if (facts().effect === 0) {
      await perform('ensure-receipt');
      stopped = stoppedResult();
      if (stopped) return stopped;
    }
    await perform('record-completion');
    stopped = stoppedResult();
    if (stopped) return stopped;
    return finish('completed', 'receipt-and-checkpoint-confirmed');
  }
}
