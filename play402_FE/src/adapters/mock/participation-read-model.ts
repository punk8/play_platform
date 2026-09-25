import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { record, revision } from '../../modules/foundation/validation';
import { localRound } from '../../modules/foundation/references';
import { StoredParticipation, type ParticipationTransaction } from './participation-ledger';
import { arrayValues, assertScope, captureJson } from './values';
import { loadSnapshot, MockStateError, parseSnapshotKey, type SnapshotStore } from './snapshot-store';

type Source = ReturnType<StoredParticipation['read']>;
type Position = Readonly<{ journalRevision: number; clockRevision: number }>;
type Transaction = Omit<ParticipationTransaction, 'approval'>;
const version = 'participation-read-v1' as const;
const verified = new WeakSet<object>();
function invalid(): never { throw new MockStateError('CHECKPOINT_INVALID', 'Participation read model differs from its validated source.'); }

export function participationReadKey(scope: ScenarioScope) {
  return parseSnapshotKey({ scope, namespace: 'participation-read-model', recordId: 'default' });
}

/** Historical positions must describe a possible prefix of both source histories. */
function derive(source: Source, position: Position) {
  const { journalRevision, clockRevision } = position;
  if (journalRevision > source.revision || clockRevision > source.clock.context.clockRevision) invalid();
  const history = source.history.slice(0, journalRevision);
  const next = source.history[journalRevision];
  if (history.some(row => row.command.context.clockRevision > clockRevision) ||
      (next && next.command.context.clockRevision < clockRevision)) invalid();
  const observedAtMs = clockRevision === 0 ? source.clock.initialNowMs : source.clock.history[clockRevision - 1].toTimeMs;
  const byId = new Map(source.transactions.map(tx => [tx.ref.id, tx]));
  const transactions = new Map<string, Transaction>();
  for (const row of history) {
    const original = byId.get(row.result.transactionId);
    if (!original) invalid();
    const { ref, requestId, actor, asset, round, ticketCount, amountAtoms, createdAtMs } = original;
    transactions.set(ref.id, Object.freeze({ ref, requestId, actor, asset, round, ticketCount, amountAtoms, createdAtMs,
      updatedAtMs: row.atMs, status: row.result.status, ...(row.result.receipt ? { receipt: row.result.receipt } : {}) }));
  }
  const entries = Object.freeze(source.events.filter(event => transactions.get(event.transactionId)?.status === 'confirmed'));
  const totalTickets = entries.reduce((sum, entry) => sum + BigInt(entry.ticketCount), BigInt(0)).toString();
  const participationAmountAtoms = entries.reduce((sum, entry) => sum + BigInt(entry.amountAtoms), BigInt(0)).toString();
  const { roundId, ruleVersion, assetId, opensAtMs, closesAtMs, limits, unitPriceAtoms } = source.round;
  const round = Object.freeze({ ref: localRound(source.scope, roundId, ruleVersion), asset: source.vault.asset,
    opensAtMs, closesAtMs, limits, unitPriceAtoms, totalTickets, participationAmountAtoms,
    participantCount: new Set(entries.map(entry => entry.accountId)).size, successfulPurchases: entries.length,
    status: observedAtMs < opensAtMs ? 'not-open' as const : observedAtMs >= closesAtMs ? 'closed' as const : 'open' as const });
  const accounts = Object.freeze([...new Map(source.balances.map(row => [row.account.accountId, row.account])).values()]);
  const data = Object.freeze({ round, accounts, transactions: Object.freeze([...transactions.values()]), entries });
  const sourceDigest = captureJson({ genesisDigest: source.genesisDigest,
    round: { roundId, ruleVersion, assetId, opensAtMs, closesAtMs, limits }, history,
    clockHistory: source.clock.history.slice(0, clockRevision), initialNowMs: source.clock.initialNowMs }).digest;
  return { data, checkpoint: Object.freeze({ ...position, observedAtMs, sourceDigest }) };
}

function view(source: Source, savedRevision: number, derived: ReturnType<typeof derive>) {
  const result = Object.freeze({ schemaVersion: 1 as const, mode: 'local-mock' as const,
    executionKind: 'simulated-participation' as const, projectionVersion: version, scope: source.scope,
    revision: savedRevision, ...derived,
    freshness: Object.freeze({
      state: source.revision === derived.checkpoint.journalRevision && source.clock.context.clockRevision === derived.checkpoint.clockRevision
        ? 'current' as const : 'behind' as const,
      sourceJournalRevision: source.revision, sourceClockRevision: source.clock.context.clockRevision,
    }) });
  verified.add(result);
  return result;
}
export type ParticipationReadView = ReturnType<typeof view>;

/** Internal provenance gate, not a wire parser or player authentication. */
export function isVerifiedParticipationReadView(value: unknown): value is ParticipationReadView {
  return typeof value === 'object' && value !== null && verified.has(value);
}

/** Rebuilds a derived read copy; never calls a purchase, clock or funds mutation. */
export class StoredParticipationReadModel {
  readonly #scope: ScenarioScope;
  constructor(private readonly store: SnapshotStore, scope: ScenarioScope) { this.#scope = parseScenarioScope(scope); }

  #load(source: Source) {
    const saved = loadSnapshot(this.store, participationReadKey(this.#scope));
    if (!saved) return null;
    const data = record(saved.value, ['schemaVersion', 'projectionVersion', 'scope', 'genesisDigest', 'checkpoints', 'data'], 'participation read model');
    if (data.schemaVersion !== 1 || data.projectionVersion !== version || data.genesisDigest !== source.genesisDigest) invalid();
    assertScope(this.#scope, parseScenarioScope(data.scope));
    const checkpoints = arrayValues(data.checkpoints).map(raw => {
      const item = record(raw, ['journalRevision', 'clockRevision'], 'projection checkpoint');
      return Object.freeze({ journalRevision: revision(item.journalRevision, 'journal revision'), clockRevision: revision(item.clockRevision, 'clock revision') });
    });
    if (!checkpoints.length || saved.revision !== checkpoints.length - 1) invalid();
    let previous: Position | undefined;
    let derived: ReturnType<typeof derive> | undefined;
    for (const position of checkpoints) {
      if (previous && (position.journalRevision < previous.journalRevision || position.clockRevision < previous.clockRevision ||
          (position.journalRevision === previous.journalRevision && position.clockRevision === previous.clockRevision))) invalid();
      derived = derive(source, position);
      previous = position;
    }
    if (!derived || captureJson(derived.data).canonical !== captureJson(data.data).canonical) invalid();
    return { saved, checkpoints, derived };
  }

  read(): ParticipationReadView | null {
    const source = new StoredParticipation(this.store, this.#scope).read();
    const loaded = this.#load(source);
    return loaded ? view(source, loaded.saved.revision, loaded.derived) : null;
  }

  sync() {
    const source = new StoredParticipation(this.store, this.#scope).read();
    const loaded = this.#load(source);
    const position = Object.freeze({ journalRevision: source.revision, clockRevision: source.clock.context.clockRevision });
    if (loaded && loaded.derived.checkpoint.journalRevision === position.journalRevision && loaded.derived.checkpoint.clockRevision === position.clockRevision) {
      return Object.freeze({ applied: false, view: view(source, loaded.saved.revision, loaded.derived) });
    }
    const derived = derive(source, position);
    const saved = this.store.compareAndSwap(participationReadKey(this.#scope), loaded?.saved.revision ?? null, {
      schemaVersion: 1, projectionVersion: version, scope: this.#scope, genesisDigest: source.genesisDigest,
      checkpoints: [...(loaded?.checkpoints ?? []), position], data: derived.data,
    });
    return Object.freeze({ applied: true, view: view(source, saved.revision, derived) });
  }
}
