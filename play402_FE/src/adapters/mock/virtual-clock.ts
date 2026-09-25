import { assertCurrentContext, parseLocalContext, parseScenarioScope, scenarioKey, scenarioScope, type LocalContext, type ScenarioScope } from '../../modules/foundation/context';
import { virtualAccount, type VirtualAccountRef } from '../../modules/foundation/references';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { arrayValues, assertScope, captureJson } from './values';
import { loadSnapshot, MockStateError, parseSnapshotKey, type SnapshotKey, type SnapshotStore, type StoredSnapshot } from './snapshot-store';

type Advance = Readonly<{ commandId: string; context: LocalContext; actor: VirtualAccountRef; toTimeMs: number; reasonCode: string }>;
type ClockHistory = Readonly<Advance & { fromTimeMs: number; fromClockRevision: number; toClockRevision: number }>;
export type ClockView = Readonly<{ context: LocalContext; initialNowMs: number; nowMs: number; history: readonly ClockHistory[] }>;

export function parseClockAdvance(input: unknown): Advance {
  const data = record(input, ['commandId', 'context', 'actor', 'toTimeMs', 'reasonCode'], 'clock command');
  const context = parseLocalContext(data.context);
  const actorInput = record(data.actor, ['kind', 'scope', 'accountId'], 'clock actor');
  if (actorInput.kind !== 'virtual-account') return invalid('clock actor');
  const actor = virtualAccount(parseScenarioScope(actorInput.scope), actorInput.accountId);
  assertScope(scenarioScope(context), actor.scope);
  return Object.freeze({ commandId: identifier(data.commandId, 'commandId'), context, actor, toTimeMs: revision(data.toTimeMs, 'toTimeMs'), reasonCode: identifier(data.reasonCode, 'reasonCode') });
}

/** Uses a supplied store, no wall clock. Runtime controller/authentication is deliberately absent. */
export class StoredVirtualClock {
  readonly #store: SnapshotStore;
  readonly #scope: ScenarioScope;
  readonly #key: SnapshotKey;
  constructor(store: SnapshotStore, scope: ScenarioScope) {
    this.#store = store;
    this.#scope = parseScenarioScope(scope);
    this.#key = parseSnapshotKey({ scope: this.#scope, namespace: 'clock', recordId: 'default' });
  }

  #decode(snapshot: StoredSnapshot): ClockView {
    const data = record(snapshot.value, ['schemaVersion', 'scope', 'initialNowMs', 'nowMs', 'history'], 'clock snapshot');
    if (data.schemaVersion !== 1) throw new MockStateError('CHECKPOINT_INVALID', 'Unsupported clock schema.');
    assertScope(this.#scope, parseScenarioScope(data.scope));
    const initialNowMs = revision(data.initialNowMs, 'initialNowMs');
    let nowMs = initialNowMs;
    const seen = new Set<string>();
    const history = arrayValues(data.history).map((raw, index) => {
      const row = record(raw, ['commandId', 'context', 'actor', 'toTimeMs', 'reasonCode', 'fromTimeMs', 'fromClockRevision', 'toClockRevision'], 'clock history');
      const { fromTimeMs, fromClockRevision, toClockRevision, ...input } = row;
      const command = parseClockAdvance(input);
      assertCurrentContext(parseLocalContext({ ...this.#scope, clockRevision: index }), command.context);
      if (seen.has(command.commandId) || fromTimeMs !== nowMs || fromClockRevision !== index || toClockRevision !== index + 1 || command.toTimeMs <= nowMs) {
        throw new MockStateError('CHECKPOINT_INVALID', 'Clock history is inconsistent.');
      }
      seen.add(command.commandId);
      const parsed = Object.freeze({ ...command, fromTimeMs: nowMs, fromClockRevision: index, toClockRevision: index + 1 });
      nowMs = command.toTimeMs;
      return parsed;
    });
    if (data.nowMs !== nowMs || snapshot.revision !== history.length) throw new MockStateError('CHECKPOINT_INVALID', 'Clock value or revision differs from history.');
    return Object.freeze({ context: parseLocalContext({ ...this.#scope, clockRevision: history.length }), initialNowMs, nowMs, history: Object.freeze(history) });
  }

  #load(): Readonly<{ snapshot: StoredSnapshot; clock: ClockView }> {
    const snapshot = loadSnapshot(this.#store, this.#key);
    if (!snapshot) throw new MockStateError('NOT_FOUND', 'Clock has not been initialized.');
    return { snapshot, clock: this.#decode(snapshot) };
  }

  initialize(initialNowMs: number): ClockView {
    const nowMs = revision(initialNowMs, 'initialNowMs');
    const saved = this.#store.compareAndSwap(this.#key, null, { schemaVersion: 1, scope: this.#scope, initialNowMs: nowMs, nowMs, history: [] });
    return this.#decode(saved);
  }

  read(): ClockView { return this.#load().clock; }

  advance(input: unknown): ClockView {
    const command = parseClockAdvance(input);
    assertScope(this.#scope, command.actor.scope);
    const { snapshot, clock } = this.#load();
    const previous = clock.history.find((item) => item.commandId === command.commandId);
    if (previous) {
      const { fromTimeMs, fromClockRevision, toClockRevision, ...original } = previous;
      void fromTimeMs; void fromClockRevision; void toClockRevision;
      if (captureJson(original).canonical !== captureJson(command).canonical) throw new MockStateError('COMMAND_CONFLICT', 'Clock command identifier has different parameters.');
      return clock;
    }
    assertCurrentContext(clock.context, command.context);
    if (command.toTimeMs <= clock.nowMs) return invalid('forward clock time');
    const nextRevision = revision(clock.context.clockRevision + 1, 'next clock revision');
    const row = { ...command, fromTimeMs: clock.nowMs, fromClockRevision: clock.context.clockRevision, toClockRevision: nextRevision };
    const saved = this.#store.compareAndSwap(this.#key, snapshot.revision, {
      schemaVersion: 1, scope: this.#scope, initialNowMs: clock.initialNowMs,
      nowMs: command.toTimeMs, history: [...clock.history, row],
    });
    return this.#decode(saved);
  }
}

/** Identifies an explicit schedule window only. Does not allocate/reset rewards or open rounds. */
export function budgetPeriodAt(scope: ScenarioScope, time: number, input: unknown): Readonly<{ budgetPeriodId: string; ordinal: string; startsAtMs: number; endsAtMs: number }> | null {
  const identity = scenarioKey(scope);
  const nowMs = revision(time, 'budget time');
  const data = record(input, ['scheduleId', 'anchorMs', 'durationMs'], 'budget schedule');
  const scheduleId = identifier(data.scheduleId, 'scheduleId');
  const anchorMs = revision(data.anchorMs, 'anchorMs');
  const durationMs = revision(data.durationMs, 'durationMs');
  if (durationMs === 0) return invalid('budget duration');
  if (nowMs < anchorMs) return null;
  const ordinal = (BigInt(nowMs) - BigInt(anchorMs)) / BigInt(durationMs);
  const start = BigInt(anchorMs) + ordinal * BigInt(durationMs);
  const end = start + BigInt(durationMs);
  if (end > BigInt(Number.MAX_SAFE_INTEGER)) return invalid('budget time overflow');
  return Object.freeze({
    budgetPeriodId: `mock-budget-${captureJson([identity, scheduleId, anchorMs, durationMs, ordinal.toString()]).digest}`,
    ordinal: ordinal.toString(), startsAtMs: Number(start), endsAtMs: Number(end),
  });
}
