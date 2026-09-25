import assert from 'node:assert/strict';
import { parseScenarioScope, type ScenarioScope } from '../../src/modules/foundation/context';
import { referenceKey, virtualAccount, type MockTransactionRef } from '../../src/modules/foundation/references';
import { MemoryIntentJournal, type TransactionView } from '../../src/adapters/mock/intent-journal';
import { MemoryEventInbox, type MockEvent } from '../../src/adapters/mock/event-inbox';
import { MemoryBlockArchive, type SealedMockBlock } from '../../src/adapters/mock/block-archive';
import { MemorySnapshotStore } from '../../src/adapters/mock/snapshot-store';
import { StoredVirtualClock } from '../../src/adapters/mock/virtual-clock';
import { MarkerProjection } from '../../src/adapters/mock/marker-projection';
import { MemoryMarkerQuery } from '../../src/adapters/mock/marker-query';
import { MarkerResponseGate } from '../../src/adapters/client/marker-response-gate';
import type { MarkerViewRequest } from '../../src/adapters/client/marker-view-contract';

const anchor = Object.freeze({ blockNumber: '0', blockHash: 'mock-root' });
const projectionId = 'rehearsal-markers';

function assemble(scope: ScenarioScope, store = new MemorySnapshotStore()) {
  const clock = new StoredVirtualClock(store, scope);
  const journal = new MemoryIntentJournal(scope);
  const inbox = new MemoryEventInbox(scope);
  const archive = new MemoryBlockArchive(scope, anchor);
  const projection = new MarkerProjection(store, archive, projectionId);
  const availability = { online: true };
  const query = new MemoryMarkerQuery({ read() {
    if (!availability.online) throw new Error('Fixture source is offline.');
    return projection.read();
  } }, scope, { maxSnapshots: 32, maxPageSize: 4 }, () => clock.read().nowMs);
  return { scope, store, clock, journal, inbox, archive, projection, query, availability,
    gate: new MarkerResponseGate(), actor: virtualAccount(scope, 'alice'),
    blocks: [] as SealedMockBlock[], refs: [] as MockTransactionRef[] };
}
export type Harness = ReturnType<typeof assemble>;

/** Test-only composition; no API, wallet, database, environment or network access. */
export function createHarness(scenarioId: string): Harness {
  const h = assemble(parseScenarioScope({ mode: 'local-mock', schemaVersion: 1,
    environmentId: 'test-rehearsal', scenarioId, scenarioRevision: 0 }));
  h.clock.initialize(1000);
  h.projection.sync({ requestId: 'initialize', targetHead: anchor.blockHash, expectedRevision: null });
  return h;
}

export function advance(h: Harness, commandId: string, toTimeMs: number) {
  return h.clock.advance({ commandId, context: h.clock.read().context, actor: h.actor,
    toTimeMs, reasonCode: 'test-advance' });
}

export function intentInput(tx: TransactionView) {
  const { context, actor, requestId, actionType, ruleVersion, parameters, createdAtMs } = tx.intent;
  return { context, actor, requestId, actionType, ruleVersion, parameters, createdAtMs };
}

export function registerMarker(h: Harness, requestId: string, marker: string) {
  const time = h.clock.read();
  const result = h.journal.register(time.context, { context: time.context, actor: h.actor,
    requestId, actionType: 'test.record-marker', ruleVersion: 'technical-v1',
    parameters: { marker }, createdAtMs: time.nowMs });
  if (result.created) h.refs.push(result.transaction.ref);
  return result.transaction;
}

export function submit(h: Harness, tx: TransactionView) {
  const current = h.journal.get(tx.ref)!;
  return h.journal.observe({ eventId: `${tx.intent.requestId}-submitted`, transaction: tx.ref,
    type: 'submitted', expectedVersion: current.version, observedAtMs: h.clock.read().nowMs });
}

export function rawEvent(event: MockEvent): Omit<MockEvent, 'eventId'> {
  const { eventId, ...raw } = event;
  void eventId;
  return raw;
}

export function rawBlock(block: SealedMockBlock) {
  return { ...block, events: block.events.map(rawEvent) };
}

/** One successful marker per sealed fixture block; never used for a business transaction. */
export function confirmMarker(h: Harness, tx: TransactionView, blockHash: string, parentHash: string, blockNumber: string) {
  let current = h.journal.get(tx.ref)!;
  if (current.status === 'awaiting-confirmation') current = submit(h, current);
  const receipt = { receiptId: `${tx.intent.requestId}-receipt`, transaction: tx.ref,
    executionKind: 'no-funds-test', outcome: 'confirmed', blockNumber, blockHash };
  h.journal.observe({ eventId: `${tx.intent.requestId}-confirmed`, transaction: tx.ref,
    type: 'confirmed', expectedVersion: current.version, observedAtMs: h.clock.read().nowMs, receipt });
  const event = { sourceKind: 'local-mock', executionKind: 'no-funds-test', scope: h.scope,
    blockNumber, blockHash, parentHash, transaction: tx.ref, transactionIndex: 0, logIndex: 0,
    eventType: 'test.marker-recorded', payloadVersion: 1, ruleVersion: tx.intent.ruleVersion,
    payload: tx.intent.parameters };
  h.inbox.ingest(event);
  const block = h.archive.add({ scope: h.scope, sourceKind: 'local-mock', executionKind: 'no-funds-test',
    completeness: 'sealed', blockNumber, blockHash, parentHash, events: [event] });
  h.blocks.push(block);
  return block;
}

export function sync(h: Harness, requestId: string, targetHead: string) {
  return h.projection.sync({ requestId, targetHead, expectedRevision: h.projection.read()?.revision ?? null });
}

export function request(h: Harness, requestId: string, overrides: Partial<MarkerViewRequest> = {}): MarkerViewRequest {
  return { requestId, scope: h.scope, viewer: h.actor, filter: { marker: null, blockHash: null },
    sort: 'source-asc', pageSize: 2, cursor: null, ...overrides };
}

/** Additional fixture assertions, not authentication or a production cross-store transaction. */
export function assertMarkerLinks(h: Harness, blocks: readonly SealedMockBlock[] = h.blocks): void {
  for (const block of blocks) {
    assert.deepEqual(h.inbox.eventsForBlock(block.blockHash), block.events);
    for (const event of block.events) {
      assert.equal(event.sourceKind, 'local-mock');
      assert.equal(event.executionKind, 'no-funds-test');
      assert.equal(event.eventType, 'test.marker-recorded');
      assert.equal(event.payloadVersion, 1);
      const tx = h.journal.get(event.transaction);
      assert.ok(tx, 'Source event must refer to a registered intent.');
      assert.equal(tx.intent.executionKind, 'no-funds-test');
      assert.equal(tx.intent.actionType, 'test.record-marker');
      assert.equal(event.ruleVersion, tx.intent.ruleVersion);
      assert.deepEqual(event.payload, tx.intent.parameters);
      assert.equal(event.blockHash, block.blockHash);
      assert.equal(event.blockNumber, block.blockNumber);
      const confirmation = tx.history.find((item) => item.type === 'confirmed' &&
        item.receipt?.blockHash === event.blockHash && item.receipt.blockNumber === event.blockNumber);
      assert.ok(confirmation?.receipt, 'Event must match historical confirmation evidence.');
      assert.equal(referenceKey(confirmation.receipt.transaction), referenceKey(event.transaction));
      // A detached receipt may be retracted now; the original observation still exists.
      assert.equal(confirmation.receipt.outcome, 'confirmed');
    }
  }
}

/** Reopen trusted test evidence in a NEW instance, not live rollback or durable recovery. */
export function reopenHarness(original: Harness, blocks: readonly SealedMockBlock[] = original.blocks): Harness {
  const checkpoints = JSON.parse(JSON.stringify(original.store.checkpoints(original.scope)));
  const h = assemble(original.scope, new MemorySnapshotStore(checkpoints));
  for (const ref of original.refs) {
    const saved = JSON.parse(JSON.stringify(original.journal.get(ref))) as TransactionView;
    // Historical registration context is replay evidence, not a new live command.
    const restored = h.journal.register(saved.intent.context, intentInput(saved)).transaction;
    h.refs.push(restored.ref);
    for (const observation of saved.history) h.journal.observe(observation);
    assert.deepEqual(h.journal.get(ref), saved);
  }
  for (const saved of blocks) {
    const raw = JSON.parse(JSON.stringify(rawBlock(saved)));
    h.inbox.ingestMany(raw.events);
    h.blocks.push(h.archive.add(raw));
  }
  assertMarkerLinks(h);
  assert.deepEqual(h.clock.read(), original.clock.read());
  assert.deepEqual(h.projection.read(), original.projection.read());
  return h;
}
