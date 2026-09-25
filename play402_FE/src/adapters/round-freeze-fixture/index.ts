import { inspectClosedTicketEvidence, type ClosedTicketEvidence } from '../closed-ticket-evidence/index';
import { assetGenesisKey, StoredAssetGenesis } from '../mock/asset-genesis';
import { participationKey, StoredParticipation } from '../mock/participation-ledger';
import { parseParticipationCommand, parseParticipationInitialization } from '../mock/participation-values';
import { MemorySnapshotStore, type StoredSnapshot } from '../mock/snapshot-store';
import { assertScope, captureJson, hashText } from '../mock/values';
import { parseClockAdvance, StoredVirtualClock } from '../mock/virtual-clock';
import { assertCurrentContext, parseLocalContext, parseScenarioScope, scenarioScope } from '../../modules/foundation/context';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';

type ErrorCode = 'INVALID_INPUT' | 'OPERATION_REJECTED' | 'ROUND_NOT_CLOSED' | 'CAPACITY_EXCEEDED' |
  'COMMIT_NOT_WRITTEN' | 'COMMIT_OUTCOME_UNKNOWN' | 'OBSERVATION_UNAVAILABLE';
const messages: Record<ErrorCode, string> = {
  INVALID_INPUT: 'Round freeze fixture input is invalid.',
  OPERATION_REJECTED: 'The round freeze fixture operation was rejected.',
  ROUND_NOT_CLOSED: 'The owned round has not reached its cutoff.',
  CAPACITY_EXCEEDED: 'The round freeze fixture representation capacity was exceeded.',
  COMMIT_NOT_WRITTEN: 'The staged operation was not committed.',
  COMMIT_OUTCOME_UNKNOWN: 'The operation acknowledgment is unavailable; observe the original fixture.',
  OBSERVATION_UNAVAILABLE: 'No trustworthy observation is available.',
};

export class RoundFreezeFixtureError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'RoundFreezeFixtureError';
  }
}

/** Phase-owned classification never inspects arbitrary thrown values. */
function guarded<T>(code: ErrorCode, action: () => T): T {
  try { return action(); }
  catch { throw new RoundFreezeFixtureError(code); }
}

function detached<T>(value: T): T {
  return captureJson(value).value as unknown as T;
}

function parseConfig(input: unknown) {
  const data = record(captureJson(input).value, ['realmId', 'executionProfile', 'scope', 'initialization', 'limits'], 'freeze configuration');
  if (data.executionProfile !== 'freeze-only-awaiting-provider') invalid('freeze execution profile');
  const initialization = parseParticipationInitialization(data.initialization);
  if (initialization.assets.initializedAtMs >= initialization.round.opensAtMs) invalid('pre-open initialization');
  const limits = record(data.limits, ['maxStateBytes'], 'freeze limits');
  const maxStateBytes = revision(limits.maxStateBytes, 'maxStateBytes');
  if (maxStateBytes < 1 || maxStateBytes > 65536) invalid('maxStateBytes');
  return detached({
    realmId: identifier(data.realmId, 'realmId'), executionProfile: 'freeze-only-awaiting-provider' as const,
    scope: parseScenarioScope(data.scope), initialization, limits: { maxStateBytes },
  });
}

type Config = ReturnType<typeof parseConfig>;
type ParticipationView = ReturnType<StoredParticipation['read']>;
export type FreezeRecord = Readonly<{
  schemaVersion: 1; executionKind: 'simulated-round-freeze'; authority: 'owned-memory-fixture';
  realmId: string; configDigest: string; freezeId: string; createdByCommandId: string;
  frozenAtMs: number; rootRevision: number; evidence: ClosedTicketEvidence;
}>;
type Root = Readonly<{
  schemaVersion: 1; config: Config; configDigest: string; revision: number;
  checkpoints: readonly StoredSnapshot[]; freeze: FreezeRecord | null;
}>;
export type RoundFreezeFixtureView = Readonly<{
  schemaVersion: 1; executionKind: 'simulated-round-freeze-fixture'; realmId: string;
  executionProfile: 'freeze-only-awaiting-provider'; configDigest: string; revision: number;
  participation: ParticipationView; freeze: FreezeRecord | null;
}>;
type Operation = 'inspect' | 'observe-freeze' | 'participation' | 'advance-clock' | 'freeze';
type Fault = Readonly<{ operation: Operation; phase: 'before-operation' | 'after-commit' }>;

function checkpoints(store: MemorySnapshotStore, config: Config): readonly StoredSnapshot[] {
  const keys = [assetGenesisKey(config.scope), { scope: config.scope, namespace: 'clock', recordId: 'default' }, participationKey(config.scope)];
  return keys.map(key => {
    const row = store.load(key);
    if (!row) invalid('owned checkpoint');
    return row;
  });
}

function inspection(root: Root, participation: ParticipationView): RoundFreezeFixtureView {
  return {
    schemaVersion: 1, executionKind: 'simulated-round-freeze-fixture', realmId: root.config.realmId,
    executionProfile: root.config.executionProfile, configDigest: root.configDigest,
    revision: root.revision, participation, freeze: root.freeze,
  };
}

/** Root admission includes the expanded observation, not only a small command receipt. */
function admit(root: Root, participation: ParticipationView) {
  return guarded('CAPACITY_EXCEEDED', () => {
    const captured = captureJson(root);
    if (Buffer.byteLength(captured.canonical, 'utf8') > root.config.limits.maxStateBytes) invalid('root capacity');
    const safeRoot = captured.value as unknown as Root;
    const view = detached(inspection(safeRoot, participation));
    return { root: safeRoot, view };
  });
}

function closedEvidence(root: Root, rows: readonly StoredSnapshot[], participation: ParticipationView) {
  return inspectClosedTicketEvidence({
    scope: root.config.scope, round: root.config.initialization.round,
    asset: participation.vault.asset, genesisDigest: participation.genesisDigest, checkpoints: rows,
  });
}

/** A new, synchronous, test-only authority. No import, public identity or durable recovery. */
export class MemoryRoundFreezeFixture {
  #root: Root;
  #pending: Fault | null = null;

  constructor(input: unknown) {
    const config = guarded('INVALID_INPUT', () => parseConfig(input));
    const initial = guarded('INVALID_INPUT', () => {
      const store = new MemorySnapshotStore();
      new StoredAssetGenesis(store, config.scope).initialize(config.initialization.assets);
      new StoredVirtualClock(store, config.scope).initialize(config.initialization.assets.initializedAtMs);
      const participation = new StoredParticipation(store, config.scope).initialize(config.initialization.round).state;
      const root: Root = {
        schemaVersion: 1, config, configDigest: hashText(`play402-round-freeze-config-v1:${captureJson(config).canonical}`),
        revision: 0, checkpoints: checkpoints(store, config), freeze: null,
      };
      return { root, participation };
    });
    this.#root = admit(initial.root, initial.participation).root;
  }

  #stage(root: Root) {
    return guarded('OPERATION_REJECTED', () => {
      const store = new MemorySnapshotStore(root.checkpoints);
      return { store, ledger: new StoredParticipation(store, root.config.scope), clock: new StoredVirtualClock(store, root.config.scope) };
    });
  }

  #prepare(original: Root, store: MemorySnapshotStore, freeze: FreezeRecord | null = original.freeze) {
    const prepared = guarded('OPERATION_REJECTED', () => {
      const rows = checkpoints(store, original.config);
      const participation = new StoredParticipation(store, original.config.scope).read();
      if (original.freeze && (freeze !== original.freeze ||
          closedEvidence(original, rows, participation).ticketSetDigest !== original.freeze.evidence.ticketSetDigest)) invalid('fixed ticket set');
      const changed = freeze !== original.freeze || rows.some((row, index) => row.digest !== original.checkpoints[index].digest);
      const candidate: Root = changed ? { ...original, checkpoints: rows, freeze, revision: revision(original.revision + 1, 'root revision') } : original;
      return { changed, candidate, participation };
    });
    const admitted = admit(prepared.candidate, prepared.participation);
    return { root: prepared.changed ? admitted.root : original, view: admitted.view };
  }

  #finish<T>(operation: Operation, original: Root, candidate: Root, response: T): T {
    const safe = guarded('CAPACITY_EXCEEDED', () => detached(response));
    const fault = this.#pending?.operation === operation ? this.#pending : null;
    if (fault) this.#pending = null;
    const read = operation === 'inspect' || operation === 'observe-freeze';
    if (fault?.phase === 'before-operation') throw new RoundFreezeFixtureError(read ? 'OBSERVATION_UNAVAILABLE' : 'COMMIT_NOT_WRITTEN');
    const changed = candidate !== original;
    if (changed) this.#root = candidate;
    if (fault?.phase === 'after-commit') throw new RoundFreezeFixtureError(changed ? 'COMMIT_OUTCOME_UNKNOWN' : 'OBSERVATION_UNAVAILABLE');
    return safe;
  }

  inspect(): RoundFreezeFixtureView {
    const original = this.#root;
    const prepared = this.#prepare(original, this.#stage(original).store);
    return this.#finish('inspect', original, original, prepared.view);
  }

  observeFreeze(): Readonly<{ revision: number; freeze: FreezeRecord | null }> {
    const original = this.#root;
    this.#prepare(original, this.#stage(original).store);
    return this.#finish('observe-freeze', original, original, { revision: original.revision, freeze: original.freeze });
  }

  applyParticipation(input: unknown): ReturnType<StoredParticipation['apply']> {
    const command = guarded('INVALID_INPUT', () => parseParticipationCommand(captureJson(input).value));
    const original = this.#root;
    const stage = this.#stage(original);
    const result = guarded('OPERATION_REJECTED', () => stage.ledger.apply(command));
    const prepared = this.#prepare(original, stage.store);
    return this.#finish('participation', original, prepared.root, result);
  }

  advanceClock(input: unknown): ReturnType<StoredVirtualClock['advance']> {
    const command = guarded('INVALID_INPUT', () => parseClockAdvance(captureJson(input).value));
    const original = this.#root;
    const stage = this.#stage(original);
    const result = guarded('OPERATION_REJECTED', () => stage.clock.advance(command));
    const prepared = this.#prepare(original, stage.store);
    return this.#finish('advance-clock', original, prepared.root, result);
  }

  freeze(input: unknown): Readonly<{ applied: boolean; freeze: FreezeRecord }> {
    const command = guarded('INVALID_INPUT', () => {
      const data = record(captureJson(input).value, ['commandId', 'context'], 'freeze command');
      return { commandId: identifier(data.commandId, 'commandId'), context: parseLocalContext(data.context) };
    });
    const original = this.#root;
    const stage = this.#stage(original);
    const participation = guarded('OPERATION_REJECTED', () => {
      const view = stage.ledger.read();
      assertScope(original.config.scope, scenarioScope(command.context));
      if (command.context.clockRevision > view.clock.context.clockRevision) invalid('future clock revision');
      if (!original.freeze) assertCurrentContext(view.clock.context, command.context);
      return view;
    });
    if (!original.freeze && participation.clock.nowMs < original.config.initialization.round.closesAtMs) {
      throw new RoundFreezeFixtureError('ROUND_NOT_CLOSED');
    }
    const freeze = original.freeze ?? guarded('OPERATION_REJECTED', (): FreezeRecord => {
      const evidence = closedEvidence(original, checkpoints(stage.store, original.config), participation);
      const identity = { realmId: original.config.realmId, configDigest: original.configDigest, ticketSetDigest: evidence.ticketSetDigest };
      return {
        schemaVersion: 1, executionKind: 'simulated-round-freeze', authority: 'owned-memory-fixture',
        realmId: original.config.realmId, configDigest: original.configDigest,
        freezeId: `mock-freeze-${hashText(`play402-round-freeze-fixture-v1:${captureJson(identity).canonical}`)}`,
        createdByCommandId: command.commandId, frozenAtMs: participation.clock.nowMs,
        rootRevision: revision(original.revision + 1, 'freeze root revision'), evidence,
      };
    });
    const prepared = this.#prepare(original, stage.store, freeze);
    return this.#finish('freeze', original, prepared.root, { applied: original.freeze === null, freeze });
  }

  failNext(input: unknown): void {
    const fault = guarded('INVALID_INPUT', (): Fault => {
      const data = record(captureJson(input).value, ['operation', 'phase'], 'fixture fault');
      const { operation, phase } = data;
      if (operation !== 'inspect' && operation !== 'observe-freeze' && operation !== 'participation' && operation !== 'advance-clock' && operation !== 'freeze') invalid('fault operation');
      if (phase !== 'before-operation' && phase !== 'after-commit') invalid('fault phase');
      if (phase === 'after-commit' && (operation === 'inspect' || operation === 'observe-freeze')) invalid('read fault phase');
      return { operation, phase };
    });
    if (this.#pending) throw new RoundFreezeFixtureError('INVALID_INPUT');
    this.#pending = fault;
  }
}
