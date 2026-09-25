import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryEventInbox } from '../src/adapters/mock/event-inbox.ts';
import { MemoryIntentJournal } from '../src/adapters/mock/intent-journal.ts';
import { mockTransaction } from '../src/modules/foundation/references.ts';
import { scope, context, event, request, receipt, observation } from './mock-fixtures.mjs';

test('FT06: identical events are deduplicated even when payload keys arrive in another order', () => {
  const inbox = new MemoryEventInbox(scope);
  const first = inbox.ingest(event({ payload: { b: '2', a: '1' } }));
  const retry = inbox.ingest(event({ payload: { a: '1', b: '2' } }));
  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal(first.event, retry.event);
  assert.equal(inbox.size, 1);
  assert.match(first.event.eventId, /^mock-event-/);
});

test('FT06: a block/log position cannot silently acquire different payload, transaction or rule', () => {
  const inbox = new MemoryEventInbox(scope);
  const first = inbox.ingest(event()).event;
  for (const patch of [{ payload: { marker: 'changed' } }, { transaction: mockTransaction(scope, 'different') }, { ruleVersion: 'technical-v2' }, { blockNumber: '2' }]) {
    assert.throws(() => inbox.ingest(event(patch)), { code: 'EVENT_CONFLICT' });
  }
  assert.deepEqual(inbox.eventsForBlock('mock-block-a'), [first]);
});

test('FT06: delayed/out-of-order delivery sorts by log position without implying projection success', () => {
  const inbox = new MemoryEventInbox(scope);
  inbox.ingest(event({ logIndex: 2 }));
  inbox.ingest(event({ logIndex: 0 }));
  inbox.ingest(event({ logIndex: 1 }));
  assert.deepEqual(inbox.eventsForBlock('mock-block-a').map(({ logIndex }) => logIndex), [0, 1, 2]);
  assert.equal('projectionCursor' in inbox, false);
});

test('FT07 partial: different branches at the same height are retained, not auto-selected', () => {
  const inbox = new MemoryEventInbox(scope);
  const a = inbox.ingest(event()).event;
  const b = inbox.ingest(event({ blockHash: 'mock-block-b' })).event;
  assert.notEqual(a.eventId, b.eventId);
  assert.equal(inbox.size, 2);
  assert.equal(inbox.eventsForBlock('mock-block-a').length, 1);
  assert.equal(inbox.eventsForBlock('mock-block-b').length, 1);
  assert.equal('canonicalHead' in inbox, false);
});

test('FT06: a batch containing a conflict or malformed event is wholly rejected', () => {
  const inbox = new MemoryEventInbox(scope);
  inbox.ingest(event());
  for (const invalid of [event({ payload: 'conflict' }), event({ payloadVersion: 2 })]) {
    assert.throws(() => inbox.ingestMany([event({ logIndex: 1 }), invalid]));
    assert.equal(inbox.size, 1);
  }
  const results = inbox.ingestMany([event({ logIndex: 1 }), event({ logIndex: 1 }), event({ logIndex: 2 })]);
  assert.deepEqual(results.map(({ duplicate }) => duplicate), [false, true, false]);
  assert.equal(inbox.size, 3);
});

test('WP03: block metadata and transaction/log order must remain internally consistent', () => {
  const inbox = new MemoryEventInbox(scope);
  inbox.ingest(event());
  for (const patch of [
    { logIndex: 1, parentHash: 'other-parent' },
    { logIndex: 1, transactionIndex: 1 },
    { logIndex: 1, transaction: mockTransaction(scope, 'other-tx') },
  ]) assert.throws(() => inbox.ingest(event(patch)), { code: 'EVENT_CONFLICT' });
  inbox.ingest(event({ logIndex: 2, transactionIndex: 2, transaction: mockTransaction(scope, 'tx-two') }));
  assert.throws(() => inbox.ingest(event({ logIndex: 3, transactionIndex: 1, transaction: mockTransaction(scope, 'tx-three') })), { code: 'EVENT_CONFLICT' });
});

test('FT01/FT06: event envelopes reject foreign scope, real-network identity and malformed metadata', () => {
  const inbox = new MemoryEventInbox(scope);
  for (const patch of [
    { sourceKind: 'chain' }, { executionKind: 'payment' }, { chainId: 1 }, { eventId: 'client-id' },
    { blockNumber: '-1' }, { parentHash: 'mock-block-a' }, { transactionIndex: 0.5 }, { logIndex: -1 },
    { payloadVersion: 2 }, { payload: { value: 0.1 } },
  ]) assert.throws(() => inbox.ingest(event(patch)), { code: 'INVALID_INPUT' });
  assert.throws(() => inbox.ingest(event({ scope: { ...scope, scenarioRevision: 1 } })), { code: 'CONTEXT_MISMATCH' });
  assert.throws(() => inbox.ingest(event({ transaction: mockTransaction({ ...scope, scenarioId: 'other' }, 'tx-one') })), { code: 'CONTEXT_MISMATCH' });
  assert.equal(inbox.size, 0);
});

test('WP03: inbox outputs are immutable and empty queries do not pretend to be a database', () => {
  const inbox = new MemoryEventInbox(scope);
  const source = event({ payload: { items: ['original'] } });
  const stored = inbox.ingest(source).event;
  source.payload.items[0] = 'changed';
  assert.equal(stored.payload.items[0], 'original');
  assert.ok(Object.isFrozen(stored.payload.items));
  assert.ok(Object.isFrozen(inbox.eventsForBlock('mock-block-a')));
  assert.deepEqual(inbox.eventsForBlock('missing-block'), []);
  assert.equal(inbox.size, 1);
});

test('FT05/FT06: receipt confirmation and event delivery can lag independently without duplication', () => {
  const journal = new MemoryIntentJournal(scope);
  const inbox = new MemoryEventInbox(scope);
  const tx = journal.register(context, request()).transaction;
  journal.observe(observation(tx.ref, 'submitted', 0));
  journal.observe(observation(tx.ref, 'confirmed', 1, { receipt: receipt(tx.ref) }));
  assert.equal(journal.get(tx.ref).status, 'confirmed');
  assert.equal(inbox.size, 0);
  const input = event({ transaction: tx.ref });
  inbox.ingestMany([input, input]);
  assert.equal(inbox.size, 1);
  assert.equal(journal.size, 1);
  assert.equal('tickets' in inbox.eventsForBlock('mock-block-a')[0], false);
});

test('review regression: valid boundary-size/depth payloads remain deduplicable', () => {
  let deep = null;
  for (let i = 0; i < 16; i++) deep = [deep];
  for (const payload of ['x'.repeat(65534), deep]) {
    const inbox = new MemoryEventInbox(scope);
    const input = event({ payload });
    assert.equal(inbox.ingest(input).duplicate, false);
    assert.equal(inbox.ingest(input).duplicate, true);
    assert.equal(inbox.size, 1);
  }
});

test('review regression: batch accessors and custom iterators cannot execute or hide events', () => {
  const inbox = new MemoryEventInbox(scope);
  let invoked = false;
  const getter = [event()];
  Object.defineProperty(getter, '0', { get() { invoked = true; return event(); } });
  const custom = [event()];
  custom[Symbol.iterator] = function* () { invoked = true; };
  for (const batch of [getter, custom, Array(1)]) {
    assert.throws(() => inbox.ingestMany(batch), { code: 'INVALID_INPUT' });
    assert.equal(inbox.size, 0);
  }
  assert.equal(invoked, false);
});

test('WP03: large block numbers stay exact and transaction slots are checked in reverse delivery order', () => {
  const inbox = new MemoryEventInbox(scope);
  const large = '9007199254740993123456';
  const item = inbox.ingest(event({ blockNumber: large, transactionIndex: 1, logIndex: 1 })).event;
  assert.equal(item.blockNumber, large);
  assert.throws(() => inbox.ingest(event({ blockNumber: large, transactionIndex: 2, logIndex: 0, transaction: mockTransaction(scope, 'other') })), { code: 'EVENT_CONFLICT' });
  assert.equal(inbox.size, 1);
});
