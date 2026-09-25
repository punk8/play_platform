import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { record } from '../../modules/foundation/validation';
import { captureJson, assertScope, parseMockTransaction } from '../../adapters/mock/values';
import { StoredParticipation } from '../../adapters/mock/participation-ledger';
import { StoredParticipationReadModel } from '../../adapters/mock/participation-read-model';
import { MemoryParticipationQuery, parseParticipationViewer } from '../../adapters/mock/participation-query';
import { MockStateError } from '../../adapters/mock/snapshot-store';
import { MockQueryError } from '../../adapters/mock/query-errors';
import { PgScenarioStore } from './scenario-store';
import { ScopedSnapshotSession } from './scoped-session';
import { checkParticipationSession } from './participation-runtime';
import { buildLocalLeaderboard } from '../../adapters/mock/local-leaderboard';

/** Explicit local sync and reads. Does not initialize source records or authorize a player. */
export class PersistentParticipationReadRuntime {
  constructor(private readonly store: PgScenarioStore) {}

  async #read<T>(scope: ScenarioScope, work: (session: ScopedSnapshotSession) => T) {
    const rows = await this.store.read(scope);
    if (!rows.length) throw new MockStateError('NOT_FOUND', 'Participation scenario is not initialized.');
    const session = new ScopedSnapshotSession(scope, rows);
    try { checkParticipationSession(session, scope); return work(session); }
    finally { session.close(); }
  }
  async sync(inputScope: ScenarioScope) {
    const scope = parseScenarioScope(inputScope);
    return this.store.mutate(scope, session => {
      checkParticipationSession(session, scope);
      return new StoredParticipationReadModel(session, scope).sync();
    });
  }
  async inspect(inputScope: ScenarioScope) {
    const scope = parseScenarioScope(inputScope);
    return this.#read(scope, session => new StoredParticipationReadModel(session, scope).read());
  }
  async round(inputScope: ScenarioScope) {
    const scope = parseScenarioScope(inputScope);
    const projection = await this.inspect(scope);
    if (!projection) throw new MockQueryError('SOURCE_NOT_READY');
    return Object.freeze({ scope, projectionRevision: projection.revision, checkpoint: projection.checkpoint,
      freshness: projection.freshness, round: projection.data.round });
  }
  entries(inputScope: ScenarioScope, limits: unknown) {
    const scope = parseScenarioScope(inputScope);
    return new MemoryParticipationQuery({ read: () => this.inspect(scope) }, scope, limits);
  }
  async leaderboard(inputScope: ScenarioScope) {
    const scope = parseScenarioScope(inputScope);
    return this.#read(scope, session => buildLocalLeaderboard(session, scope));
  }
  async transaction(inputScope: ScenarioScope, input: unknown) {
    const scope = parseScenarioScope(inputScope);
    const data = record(captureJson(input).value, ['viewer', 'transaction'], 'participation transaction query');
    const viewer = parseParticipationViewer(data.viewer, scope), ref = parseMockTransaction(data.transaction);
    assertScope(scope, ref.scope);
    return this.#read(scope, session => {
      const source = new StoredParticipation(session, scope).read();
      const transaction = source.transactions.find(tx => tx.ref.id === ref.id && tx.actor.accountId === viewer.accountId);
      if (!transaction) throw new MockStateError('NOT_FOUND', 'Participation transaction is unavailable for this test account.');
      const projection = new StoredParticipationReadModel(session, scope).read();
      const synced = projection?.data.entries.some(entry => entry.transactionId === transaction.ref.id) ?? false;
      return Object.freeze({ scope, viewer, sourceJournalRevision: source.revision,
        observedAtMs: source.clock.nowMs, transaction,
        recordSync: Object.freeze({ state: transaction.status !== 'confirmed' ? 'not-applicable' as const : synced ? 'synced' as const : 'not-synced' as const,
          projectionRevision: projection?.revision ?? null }) });
    });
  }
}
