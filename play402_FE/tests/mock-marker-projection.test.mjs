import test from 'node:test';
import assert from 'node:assert/strict';
import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { MemoryBlockArchive } from '../src/adapters/mock/block-archive.ts';
import { MarkerProjection } from '../src/adapters/mock/marker-projection.ts';
import { scope } from './mock-fixtures.mjs';
import { anchor, block, snapshotKey } from './mock-state-fixtures.mjs';

const setup = () => {
  const store = new MemorySnapshotStore();
  const source = new MemoryBlockArchive(scope, anchor);
  source.add(block('a', 1, 'mock-root', ['one']));
  source.add(block('b', 2, 'a', ['old']));
  source.add(block('c', 2, 'a', ['new']));
  const projection = new MarkerProjection(store, source, 'test-markers');
  return { store, source, projection };
};
const sync = (projection, targetHead, requestId = 'sync-1') => ({ targetHead, requestId, expectedRevision: projection.read()?.revision ?? null });

test('FT06: rows, processed IDs and cursor commit together; exact retry returns latest state', () => {
  const { projection } = setup();
  assert.equal(projection.read(), null);
  const firstRequest = sync(projection, 'a');
  const first = projection.sync(firstRequest);
  assert.deepEqual(first.state.rows.map((r) => r.marker), ['one']);
  assert.equal(first.state.cursor.blockHash, 'a');
  assert.deepEqual(first.state.appliedEventIds, first.state.rows.map((r) => r.eventId));
  projection.sync(sync(projection, 'b', 'sync-2'));
  const retry = projection.sync(firstRequest);
  assert.equal(retry.state.cursor.blockHash, 'b');
  assert.equal(retry.revision, 1);
  assert.throws(() => projection.sync({ ...firstRequest, targetHead: 'c' }), { code: 'COMMAND_CONFLICT' });
});

test('FT07 partial: switching the trusted head records the common ancestor and rebuilds while retaining branch audit', () => {
  const { source, projection } = setup();
  projection.sync(sync(projection, 'b'));
  const switched = projection.sync(sync(projection, 'c', 'switch'));
  assert.deepEqual(switched.state.rows.map((r) => r.marker), ['one', 'new']);
  const audit = switched.state.audit[1];
  assert.equal(audit.commonAncestor, 'a');
  assert.deepEqual(audit.detached, ['b']);
  assert.deepEqual(audit.attached, ['c']);
  assert.equal(source.pathTo('b')[1].events[0].payload.marker, 'old');
  assert.equal(source.size, 3);
});

test('FT06/WP04: an interrupted projection commit preserves all previous data and progress', () => {
  const { store, projection } = setup();
  const before = projection.sync(sync(projection, 'a'));
  const command = sync(projection, 'b', 'next');
  store.interruptNextCommit();
  assert.throws(() => projection.sync(command), { code: 'COMMIT_INTERRUPTED' });
  assert.deepEqual(projection.read(), before);
  assert.equal(projection.sync(command).state.cursor.blockHash, 'b');
});

test('FT06: unknown event handlers fail without skipping the event or advancing the cursor', () => {
  const { source, projection } = setup();
  const before = projection.sync(sync(projection, 'a'));
  const bad = block('bad', 2, 'a', ['unexpected']);
  bad.events[0].eventType = 'test.not-supported';
  source.add(bad);
  assert.throws(() => projection.sync(sync(projection, 'bad', 'bad-sync')), { code: 'UNSUPPORTED_EVENT' });
  assert.deepEqual(projection.read(), before);
});

test('FT07: missing ancestry, mismatched versions and malformed marker payloads cannot commit', () => {
  const { source, projection } = setup();
  const before = projection.sync(sync(projection, 'a'));
  assert.throws(() => projection.sync(sync(projection, 'missing', 'missing')), { code: 'SOURCE_MISSING' });
  assert.throws(() => projection.sync({ requestId: 'stale', targetHead: 'b', expectedRevision: null }), { code: 'STALE_SNAPSHOT' });
  const bad = block('bad', 2, 'a', ['invalid']);
  bad.events[0].payload = { amountAtoms: '100' };
  source.add(bad);
  assert.throws(() => projection.sync(sync(projection, 'bad', 'invalid-marker')));
  assert.deepEqual(projection.read(), before);
});

test('WP04: restored checkpoint is verified against source; new projection rebuild leaves original records untouched', () => {
  const { store, source, projection } = setup();
  const original = store.compareAndSwap(snapshotKey(), null, { marker: 'keep' });
  const first = projection.sync(sync(projection, 'b'));
  const freshStore = new MemorySnapshotStore(JSON.parse(JSON.stringify(store.checkpoints(scope))));
  assert.deepEqual(new MarkerProjection(freshStore, source, 'test-markers').read(), first);
  assert.throws(() => new MarkerProjection(freshStore, new MemoryBlockArchive(scope, anchor), 'test-markers').read(), { code: 'SOURCE_MISSING' });
  const rebuilt = new MarkerProjection(store, source, 'rebuilt-markers');
  assert.deepEqual(rebuilt.sync(sync(rebuilt, 'b')).state.rows, first.state.rows);
  assert.equal(store.load(snapshotKey()), original);
  assert.deepEqual(projection.read(), first);
});

test('FT06/FT07: empty blocks advance the cursor; rollback to the anchor removes only derived rows', () => {
  const { source, projection } = setup();
  source.add(block('empty', 3, 'b'));
  const state = projection.sync(sync(projection, 'empty'));
  assert.equal(state.state.rows.length, 2);
  assert.equal(state.state.cursor.blockNumber, '3');
  const back = projection.sync(sync(projection, 'mock-root', 'rollback-fixture'));
  assert.equal(back.state.rows.length, 0);
  assert.deepEqual(back.state.audit[1].detached, ['empty', 'b', 'a']);
  assert.equal(source.size, 4);
});

test('WP04: unavailable snapshot storage is an error, never an empty history result', () => {
  const { source } = setup();
  const unavailable = { load() { throw new Error('test-storage-offline'); }, compareAndSwap() { throw new Error('test-storage-offline'); } };
  const projection = new MarkerProjection(unavailable, source, 'unavailable');
  assert.throws(() => projection.read(), /test-storage-offline/);
  assert.throws(() => projection.sync({ requestId: 'test', targetHead: 'a', expectedRevision: null }), /test-storage-offline/);
});

test('review regression: checkpoint history cannot claim an unprocessable old head, even with a valid checksum', () => {
  const { store, source, projection } = setup();
  projection.sync(sync(projection, 'b'));
  projection.sync(sync(projection, 'c', 'switch'));
  const bad = block('bad', 2, 'a', ['unsupported']);
  bad.events[0].eventType = 'test.unsupported';
  source.add(bad);
  const saved = store.checkpoints(scope)[0];
  const value = JSON.parse(JSON.stringify(saved.value));
  value.audit[0].toHead = 'bad';
  value.audit[0].attached = ['a', 'bad'];
  value.audit[1].fromHead = 'bad';
  value.audit[1].detached = ['bad'];
  const restored = new MemorySnapshotStore();
  restored.compareAndSwap(saved.key, null, value);
  restored.compareAndSwap(saved.key, 0, value); // Valid checksum/revision, inconsistent historical reducer outcome.
  assert.throws(() => new MarkerProjection(restored, source, 'test-markers').read(), { code: 'UNSUPPORTED_EVENT' });
});

test('WP04: derived rows, progress and reducer identity are rechecked on recovery', () => {
  const { store, source, projection } = setup();
  projection.sync(sync(projection, 'b'));
  const saved = store.checkpoints(scope)[0];
  const patches = [
    { rows: [] }, { appliedEventIds: [] }, { cursor: anchor },
    { projectionVersion: 'future-version' }, { scope: { ...scope, scenarioRevision: 1 } },
  ];
  for (const patch of patches) {
    const other = new MemorySnapshotStore();
    other.compareAndSwap(saved.key, null, { ...saved.value, ...patch });
    assert.throws(() => new MarkerProjection(other, source, 'test-markers').read());
  }
});

test('WP04: projection compare-and-swap catches an interleaved writer after a validated read', () => {
  const { store, source, projection } = setup();
  const before = projection.sync(sync(projection, 'a'));
  const key = store.checkpoints(scope)[0].key;
  const competing = new MarkerProjection(store, source, 'test-markers');
  const interleaved = {
    load: (key) => store.load(key),
    compareAndSwap(key, expectedRevision, value) {
      competing.sync({ requestId: 'competitor', targetHead: 'c', expectedRevision: before.revision });
      return store.compareAndSwap(key, expectedRevision, value);
    },
  };
  assert.throws(() => new MarkerProjection(interleaved, source, 'test-markers').sync({ requestId: 'loser', targetHead: 'b', expectedRevision: before.revision }), { code: 'STALE_SNAPSHOT' });
  assert.equal(store.load(key).value.cursor.blockHash, 'c');
});
