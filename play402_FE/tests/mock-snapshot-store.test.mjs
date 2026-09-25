import test from 'node:test';
import assert from 'node:assert/strict';
import { MemorySnapshotStore, loadSnapshot, parseSnapshot } from '../src/adapters/mock/snapshot-store.ts';
import { scope } from './mock-fixtures.mjs';
import { snapshotKey } from './mock-state-fixtures.mjs';

test('WP04: snapshot compare-and-swap creates once and rejects stale writers', () => {
  const store = new MemorySnapshotStore();
  const key = snapshotKey();
  assert.equal(store.load(key), null);
  const first = store.compareAndSwap(key, null, { marker: 'one' });
  assert.equal(first.revision, 0);
  assert.throws(() => store.compareAndSwap(key, null, { marker: 'two' }), { code: 'STALE_SNAPSHOT' });
  const next = store.compareAndSwap(key, 0, { marker: 'two' });
  assert.equal(next.revision, 1);
  assert.throws(() => store.compareAndSwap(key, 0, {}), { code: 'STALE_SNAPSHOT' });
  assert.equal(store.load(key), next);
});

test('WP04: interrupted commits never partially change a snapshot and are retryable', () => {
  const store = new MemorySnapshotStore();
  const key = snapshotKey();
  const first = store.compareAndSwap(key, null, { count: 1, cursor: 'a' });
  store.interruptNextCommit();
  assert.throws(() => store.compareAndSwap(key, 0, { count: 2, cursor: 'b' }), { code: 'COMMIT_INTERRUPTED' });
  assert.equal(store.load(key), first);
  assert.equal(store.compareAndSwap(key, 0, { count: 2, cursor: 'b' }).revision, 1);
});

test('FT01: snapshots isolate namespaces, environments and scenario revisions', () => {
  const store = new MemorySnapshotStore();
  store.compareAndSwap(snapshotKey(), null, { marker: 'original' });
  for (const key of [snapshotKey('projection'), { ...snapshotKey(), scope: { ...scope, scenarioRevision: 1 } }, { ...snapshotKey(), scope: { ...scope, environmentId: 'other' } }]) {
    assert.equal(store.load(key), null);
    store.compareAndSwap(key, null, {});
  }
  assert.equal(store.checkpoints(scope).length, 2);
});

test('WP04: trusted checkpoint data can reconstruct a fresh memory store without resetting versions', () => {
  const store = new MemorySnapshotStore();
  const original = store.compareAndSwap(snapshotKey(), null, { items: ['one'] });
  const source = JSON.parse(JSON.stringify(store.checkpoints(scope)));
  const reopened = new MemorySnapshotStore(source);
  source[0].value.items[0] = 'changed';
  assert.deepEqual(reopened.load(snapshotKey()), original);
  assert.ok(Object.isFrozen(original.value.items));
  assert.equal(reopened.compareAndSwap(snapshotKey(), 0, { items: [] }).revision, 1);
  assert.equal(store.load(snapshotKey()), original);
});

test('WP04: corrupted, duplicate or unsupported checkpoints are refused', () => {
  const store = new MemorySnapshotStore();
  const saved = store.compareAndSwap(snapshotKey(), null, { marker: 'one' });
  for (const patch of [{ value: { marker: 'changed' } }, { revision: 99 }, { digest: 'made-up' }, { schemaVersion: 2 }]) {
    assert.throws(() => parseSnapshot({ ...saved, ...patch }));
  }
  assert.throws(() => new MemorySnapshotStore([saved, saved]), { code: 'CHECKPOINT_INVALID' });
  assert.throws(() => new MemorySnapshotStore(Array(1)));
  const wrongKeyStore = { load: () => saved, compareAndSwap() { throw new Error('unused'); } };
  assert.throws(() => loadSnapshot(wrongKeyStore, snapshotKey('different')), { code: 'CHECKPOINT_INVALID' });
});

test('WP04: data at the snapshot size limit can be checkpointed without wrapper-induced rejection', () => {
  const store = new MemorySnapshotStore();
  const saved = store.compareAndSwap(snapshotKey(), null, 'x'.repeat(65534));
  assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(saved))), saved);
  assert.throws(() => store.compareAndSwap(snapshotKey(), 0, 'x'.repeat(65535)));
  assert.equal(store.load(snapshotKey()), saved);
});
