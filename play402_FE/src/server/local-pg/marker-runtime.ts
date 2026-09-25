import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { StoredVirtualClock } from '../../adapters/mock/virtual-clock';
import { MemoryBlockArchive } from '../../adapters/mock/block-archive';
import { MarkerProjection } from '../../adapters/mock/marker-projection';
import { MockStateError } from '../../adapters/mock/snapshot-store';
import { parseMockTransaction } from '../../adapters/mock/values';
import { PgScenarioStore } from './scenario-store';
import { ScopedSnapshotSession } from './scoped-session';
import { decodeMarkerState, markerAnchor, markerProjectionId, saveBlock, saveTransaction } from './marker-state';

/** Trusted local controller only. No wallet, HTTP route, account authentication or funds execution. */
export class PersistentMarkerRuntime {
  constructor(private readonly store: PgScenarioStore) {}

  async initialize(input: ScenarioScope, initialNowMs: number) {
    const scope = parseScenarioScope(input);
    const initial = revision(initialNowMs, 'initial time');
    return this.store.mutate(scope, (session) => {
      if (session.entries().length) {
        const state = decodeMarkerState(session, scope);
        if (state.clock.read().initialNowMs !== initial) throw new MockStateError('COMMAND_CONFLICT', 'Scenario already has a different initial time.');
        return state.clock.read();
      }
      const clock = new StoredVirtualClock(session, scope);
      clock.initialize(initial);
      new MarkerProjection(session, new MemoryBlockArchive(scope, markerAnchor), markerProjectionId)
        .sync({ requestId: 'initialize', targetHead: markerAnchor.blockHash, expectedRevision: null });
      return decodeMarkerState(session, scope).clock.read();
    });
  }

  async inspect(input: ScenarioScope) {
    const scope = parseScenarioScope(input);
    const session = new ScopedSnapshotSession(scope, await this.store.read(scope));
    try {
      const state = decodeMarkerState(session, scope);
      return Object.freeze({ mode: 'local-mock' as const, executionKind: 'no-funds-test' as const, scope,
        clock: state.clock.read(), transactions: state.transactions, blocks: state.blocks,
        projection: state.projection.read()! });
    } finally { session.close(); }
  }

  async register(input: ScenarioScope, intent: unknown) {
    const scope = parseScenarioScope(input);
    return this.store.mutate(scope, (session) => {
      const state = decodeMarkerState(session, scope);
      const data = record(intent, ['context', 'actor', 'requestId', 'actionType', 'ruleVersion', 'parameters', 'createdAtMs'], 'marker intent');
      const parameters = record(data.parameters, ['marker'], 'marker parameters');
      identifier(parameters.marker, 'marker');
      if (data.actionType !== 'test.record-marker' || data.createdAtMs !== state.clock.read().nowMs) invalid('marker intent');
      const result = state.journal.register(state.clock.read().context, data);
      saveTransaction(session, scope, result.transaction);
      decodeMarkerState(session, scope);
      return result;
    });
  }

  async observe(input: ScenarioScope, observation: unknown) {
    const scope = parseScenarioScope(input);
    return this.store.mutate(scope, (session) => {
      const state = decodeMarkerState(session, scope);
      const data = record(observation, ['eventId', 'transaction', 'type', 'expectedVersion', 'observedAtMs', 'reasonCode', 'receipt', 'receiptId'], 'marker observation');
      if (typeof data.observedAtMs !== 'number' || data.observedAtMs > state.clock.read().nowMs) invalid('observation time');
      parseMockTransaction(data.transaction);
      const tx = state.journal.observe(data);
      saveTransaction(session, scope, tx);
      decodeMarkerState(session, scope);
      return tx;
    });
  }

  async appendBlock(input: ScenarioScope, block: unknown) {
    const scope = parseScenarioScope(input);
    return this.store.mutate(scope, (session) => {
      const state = decodeMarkerState(session, scope);
      const saved = state.archive.add(block);
      saveBlock(session, scope, saved);
      decodeMarkerState(session, scope); // Reject format-valid source without matching journal evidence.
      return saved;
    });
  }

  async advanceClock(input: ScenarioScope, command: unknown) {
    const scope = parseScenarioScope(input);
    return this.store.mutate(scope, (session) => {
      const result = decodeMarkerState(session, scope).clock.advance(command);
      decodeMarkerState(session, scope);
      return result;
    });
  }

  async syncProjection(input: ScenarioScope, command: unknown) {
    const scope = parseScenarioScope(input);
    return this.store.mutate(scope, (session) => {
      const result = decodeMarkerState(session, scope).projection.sync(command);
      decodeMarkerState(session, scope);
      return result;
    });
  }
}
