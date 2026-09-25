import assert from 'node:assert/strict';
import test from 'node:test';
import { rehearsalCases } from './rehearsal/scenarios.ts';
import { runRehearsal } from './rehearsal/runner.ts';
import { createHarness, registerMarker, confirmMarker, rawBlock, assertMarkerLinks, reopenHarness } from './rehearsal/harness.ts';
import { MemoryEventInbox } from '../src/adapters/mock/event-inbox.ts';
import { MemoryBlockArchive } from '../src/adapters/mock/block-archive.ts';

const expectedIds = [
  'success', 'index-delay-and-retries', 'unknown-and-clock', 'interrupted-projection',
  'branch-switch', 'checkpoint-reopen', 'late-client-responses', 'context-isolation',
  'fixed-pages-and-offline', 'rejected-and-failed',
];

test('the rehearsal catalog contains exactly the ten planned integration cases', () => {
  assert.deepEqual(rehearsalCases.map(({ id }) => id), expectedIds);
});
for (const id of expectedIds) {
  test(`local integration rehearsal: ${id}`, () => {
    const scenario = rehearsalCases.find((item) => item.id === id);
    assert.ok(scenario);
    // Direct execution preserves assertion locations when a developer diagnoses a failing fixture.
    assert.ok(Object.keys(scenario.run()).length > 0);
    const report = runRehearsal([scenario]);
    assert.equal(report.status, 'passed');
    assert.equal(report.passed, 1);
    assert.equal(report.failed, 0);
    assert.ok(Object.keys(report.cases[0].facts).length > 0);
  });
}

test('two fresh full rehearsals produce the same assertion-backed summary', () => {
  const first = runRehearsal();
  assert.equal(first.passed, 10);
  assert.deepEqual(runRehearsal(), first);
  assert.equal(first.mode, 'local-mock');
  assert.equal(first.executionKind, 'no-funds-test');
  assert.ok(Object.isFrozen(first.cases[0].facts));
  assert.ok(Object.isFrozen(first.cases));
});

test('an assertion failure is counted, sanitized, and does not hide later case results', () => {
  const report = runRehearsal([
    { id: 'broken', run() { assert.equal('private-test-input', 'different'); } },
    { id: 'following', run() { return { reached: true }; } },
  ]);
  assert.equal(report.status, 'failed');
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 1);
  assert.deepEqual(report.cases[0], { id: 'broken', status: 'failed', error: 'CHECK_FAILED' });
  assert.equal(JSON.stringify(report).includes('private-test-input'), false);
});

test('empty, duplicate and malformed catalogs are rejected before any case runs', () => {
  let calls = 0;
  const item = { id: 'duplicate', run() { calls++; return { reached: true }; } };
  for (const catalog of [[], [item, item], [item, { id: 'bad id', run() {} }], [item, {}], [item, { id: 'missing' }], new Array(1)]) {
    assert.throws(() => runRehearsal(catalog));
  }
  assert.equal(calls, 0);
});

test('missing, empty, asynchronous and non-finite evidence cannot be reported as passed', () => {
  for (const facts of [undefined, {}, [], Promise.resolve({ result: true }), { count: NaN }, { count: Infinity }, { count: -1 }, { value: {} }]) {
    const report = runRehearsal([{ id: 'no-evidence', run: () => facts }]);
    assert.equal(report.status, 'failed');
    assert.equal(report.cases[0].error, 'EVIDENCE_INVALID');
  }
});

test('link audit rejects mismatched intent, receipt and source event instead of trusting counts', () => {
  const h = createHarness('link-check');
  const tx = registerMarker(h, 'one', 'marker-one');
  const block = confirmMarker(h, tx, 'block-one', 'mock-root', '1');
  assertMarkerLinks(h);
  const original = rawBlock(block);
  const substitutions = [
    { payload: { marker: 'other-marker' } },
    { ruleVersion: 'other-rule' },
    { blockHash: 'other-block' },
    { blockNumber: '2' },
    { transaction: registerMarker(h, 'other', 'marker-one').ref },
  ];
  for (const changed of substitutions) {
    assert.throws(() => assertMarkerLinks(h, [{ ...block, events: [{ ...block.events[0], ...changed }] }]));
  }
  assert.equal(Object.hasOwn(original.events[0], 'eventId'), false);
  assert.equal(h.archive.size, 1);
});

test('reopening state does not accept a projection whose historical source is missing', () => {
  const h = createHarness('missing-source');
  confirmMarker(h, registerMarker(h, 'one', 'marker-one'), 'block-one', 'mock-root', '1');
  h.projection.sync({ requestId: 'sync-one', targetHead: 'block-one', expectedRevision: 0 });
  assert.throws(() => reopenHarness(h, []), { code: 'SOURCE_MISSING' });
  assert.equal(h.projection.read().state.rows.length, 1);
});

test('individually valid inbox and archive still require cross-journal correlation', () => {
  const h = createHarness('independent-link-check');
  const tx = registerMarker(h, 'one', 'marker-one');
  const original = rawBlock(confirmMarker(h, tx, 'block-one', 'mock-root', '1'));
  const other = registerMarker(h, 'other', 'marker-one');
  for (const changed of [
    { payload: { marker: 'different-marker' } },
    { ruleVersion: 'different-rule' },
    { blockHash: 'different-confirmation-block' },
    { transaction: other.ref },
  ]) {
    const event = { ...original.events[0], ...changed };
    const source = { ...original, blockHash: event.blockHash, events: [event] };
    const inbox = new MemoryEventInbox(h.scope);
    const archive = new MemoryBlockArchive(h.scope, h.archive.anchor);
    inbox.ingest(event);
    const block = archive.add(source);
    assert.deepEqual(inbox.eventsForBlock(block.blockHash), block.events);
    assert.equal(inbox.size, 1);
    assert.equal(archive.size, 1);
    assert.throws(() => assertMarkerLinks({ ...h, inbox, archive }, [block]));
  }
});

test('report evidence never evaluates getters or accepts symbol-keyed hidden fields', () => {
  let reads = 0;
  const getter = { get count() { reads++; return 1; } };
  const symbol = { count: 1, [Symbol('hidden')]: 'private-test-input' };
  for (const facts of [getter, symbol]) {
    const report = runRehearsal([{ id: 'invalid-evidence', run: () => facts }]);
    assert.equal(report.cases[0].error, 'EVIDENCE_INVALID');
    assert.equal(JSON.stringify(report).includes('private-test-input'), false);
  }
  assert.equal(reads, 0);
});

test('fresh harnesses never share journals, clocks, caches or source archives', () => {
  const a = createHarness('isolated');
  const b = createHarness('isolated');
  confirmMarker(a, registerMarker(a, 'one', 'marker-one'), 'block-one', 'mock-root', '1');
  assert.equal(b.journal.size, 0);
  assert.equal(b.inbox.size, 0);
  assert.equal(b.archive.size, 0);
  assert.equal(b.projection.read().state.rows.length, 0);
  assert.notEqual(a.query, b.query);
  assert.notEqual(a.gate, b.gate);
  assert.notEqual(a.clock, b.clock);
});
