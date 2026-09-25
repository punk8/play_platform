import { parseLocalContext, type ScenarioScope } from '../../modules/foundation/context';
import { referenceKey } from '../../modules/foundation/references';
import { identifier, record } from '../../modules/foundation/validation';
import { MemoryIntentJournal, type TransactionView } from '../../adapters/mock/intent-journal';
import { MemoryEventInbox } from '../../adapters/mock/event-inbox';
import { MemoryBlockArchive, type SealedMockBlock } from '../../adapters/mock/block-archive';
import { StoredVirtualClock } from '../../adapters/mock/virtual-clock';
import { MarkerProjection } from '../../adapters/mock/marker-projection';
import { MockStateError } from '../../adapters/mock/snapshot-store';
import { arrayValues, captureJson } from '../../adapters/mock/values';
import { ScopedSnapshotSession } from './scoped-session';

export const markerAnchor = Object.freeze({ blockNumber: '0', blockHash: 'mock-root' });
export const markerProjectionId = 'rehearsal-markers';
function corrupt(): never { throw new MockStateError('CHECKPOINT_INVALID', 'Persisted marker state is inconsistent.'); }
function same(a: unknown, b: unknown) { return captureJson(a).canonical === captureJson(b).canonical; }

export function rawSourceBlock(block: SealedMockBlock) {
  const data = record(block, ['scope', 'sourceKind', 'executionKind', 'completeness',
    'blockNumber', 'blockHash', 'parentHash', 'events'], 'source block');
  const events = arrayValues(data.events).map((input) => {
    const data = record(input, ['eventId', 'sourceKind', 'executionKind', 'scope', 'blockNumber', 'blockHash',
      'parentHash', 'transaction', 'transactionIndex', 'logIndex', 'eventType', 'payloadVersion', 'ruleVersion', 'payload'], 'source event');
    identifier(data.eventId, 'event id');
    const { eventId, ...event } = data;
    void eventId;
    return event;
  });
  return { ...data, events };
}

function save(session: ScopedSnapshotSession, scope: ScenarioScope, namespace: string, recordId: string, value: unknown) {
  const key = { scope, namespace, recordId };
  const current = session.load(key);
  if (!current || !same(current.value, value)) session.compareAndSwap(key, current?.revision ?? null, value);
}
export function saveTransaction(session: ScopedSnapshotSession, scope: ScenarioScope, tx: TransactionView) {
  save(session, scope, 'journal', tx.ref.id, tx);
}
export function saveBlock(session: ScopedSnapshotSession, scope: ScenarioScope, block: SealedMockBlock) {
  const key = { scope, namespace: 'source-block', recordId: block.blockHash };
  const old = session.load(key);
  if (old && !same(old.value, block)) throw new MockStateError('SOURCE_CONFLICT', 'Sealed source cannot be replaced.');
  if (!old) session.compareAndSwap(key, null, block);
}

/** Restores original module state and validates it, rather than trusting serialized status fields. */
export function decodeMarkerState(session: ScopedSnapshotSession, scope: ScenarioScope) {
  const clock = new StoredVirtualClock(session, scope);
  const time = clock.read();
  const journal = new MemoryIntentJournal(scope);
  const archive = new MemoryBlockArchive(scope, markerAnchor);
  const inbox = new MemoryEventInbox(scope);
  const projection = new MarkerProjection(session, archive, markerProjectionId);
  const transactions: TransactionView[] = [];
  const source: SealedMockBlock[] = [];
  for (const saved of session.entries()) {
    if (saved.key.namespace === 'clock' && saved.key.recordId === 'default' ||
        saved.key.namespace === 'projection' && saved.key.recordId === markerProjectionId) continue;
    if (saved.key.namespace === 'journal') {
      const tx = record(saved.value, ['ref', 'intent', 'status', 'version', 'updatedAtMs', 'history', 'receipt'], 'saved transaction');
      const intent = record(tx.intent, ['context', 'actor', 'requestId', 'actionType', 'ruleVersion', 'parameters',
        'parametersDigest', 'createdAtMs', 'executionKind'], 'saved intent');
      if (intent.actionType !== 'test.record-marker' || intent.executionKind !== 'no-funds-test') corrupt();
      const parameters = record(intent.parameters, ['marker'], 'marker parameters');
      identifier(parameters.marker, 'marker');
      const context = parseLocalContext(intent.context);
      if (context.clockRevision > time.context.clockRevision) corrupt();
      const historicalTime = context.clockRevision === 0 ? time.initialNowMs : time.history[context.clockRevision - 1]?.toTimeMs;
      if (intent.createdAtMs !== historicalTime) corrupt();
      const result = journal.register(context, { context, actor: intent.actor, requestId: intent.requestId,
        actionType: intent.actionType, ruleVersion: intent.ruleVersion, parameters: intent.parameters, createdAtMs: intent.createdAtMs });
      if (!result.created || result.transaction.ref.id !== saved.key.recordId) corrupt();
      let restored = result.transaction;
      for (const observation of arrayValues(tx.history)) restored = journal.observe(observation);
      if (!same(restored, saved.value) || restored.updatedAtMs > time.nowMs) corrupt();
      transactions.push(restored);
    } else if (saved.key.namespace === 'source-block') {
      const block = record(saved.value, ['scope', 'sourceKind', 'executionKind', 'completeness',
        'blockNumber', 'blockHash', 'parentHash', 'events'], 'saved source');
      if (block.blockHash !== saved.key.recordId || saved.revision !== 0) corrupt();
      // Parsing below rebuilds derived IDs and verifies the entire normalized block.
      if (typeof block.blockNumber !== 'string' || !/^(0|[1-9][0-9]*)$/.test(block.blockNumber)) corrupt();
      source.push(saved.value as unknown as SealedMockBlock);
    } else corrupt();
  }
  source.sort((a, b) => BigInt(a.blockNumber) < BigInt(b.blockNumber) ? -1 : BigInt(a.blockNumber) > BigInt(b.blockNumber) ? 1 : a.blockHash.localeCompare(b.blockHash));
  const blocks: SealedMockBlock[] = [];
  for (const saved of source) {
    const raw = rawSourceBlock(saved);
    const block = archive.add(raw);
    if (!same(saved, block)) corrupt();
    inbox.ingestMany(raw.events);
    for (const event of block.events) {
      const tx = journal.get(event.transaction);
      if (!tx || event.eventType !== 'test.marker-recorded' || event.ruleVersion !== tx.intent.ruleVersion ||
          !same(event.payload, tx.intent.parameters)) corrupt();
      const receipt = tx.history.find((item) => item.type === 'confirmed' && item.receipt?.blockHash === block.blockHash &&
        item.receipt.blockNumber === block.blockNumber)?.receipt;
      if (!receipt || referenceKey(receipt.transaction) !== referenceKey(event.transaction)) corrupt();
    }
    blocks.push(block);
  }
  if (!projection.read()) corrupt();
  return { clock, journal, archive, inbox, projection,
    transactions: Object.freeze(transactions), blocks: Object.freeze(blocks) };
}
