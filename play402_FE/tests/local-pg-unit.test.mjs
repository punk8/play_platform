import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLocalDatabaseConfig } from '../src/server/local-pg/config.ts';
import { ScopedSnapshotSession } from '../src/server/local-pg/scoped-session.ts';
import { decodeMarkerState, saveTransaction, saveBlock } from '../src/server/local-pg/marker-state.ts';
import { createHarness, registerMarker, confirmMarker, rawBlock } from './rehearsal/harness.ts';

const config = { schemaVersion: 1, mode: 'local-mock', host: '127.0.0.1', port: 55432,
  database: 'play402_local', user: 'play402_app', password: 'a'.repeat(64) };

test('local database connection configuration is explicit and immutable', () => {
  const parsed = parseLocalDatabaseConfig(config);
  assert.deepEqual(parsed, config);
  assert.ok(Object.isFrozen(parsed));
});
test('remote hosts, URL overrides, real mode, other databases and privileged users are refused', () => {
  for (const patch of [{ host: 'example.org' }, { host: 'localhost' }, { mode: 'testnet' },
    { database: 'other_project' }, { user: 'postgres' }, { connectionString: 'postgres://private' },
    { port: 0 }, { port: 65536 }, { password: '' }, { schemaVersion: 2 }]) {
    assert.throws(() => parseLocalDatabaseConfig({ ...config, ...patch }));
  }
});
test('configuration getters are not invoked and their content is not echoed', () => {
  let calls = 0;
  const input = { ...config, get password() { calls++; return 'private-input'; } };
  assert.throws(() => parseLocalDatabaseConfig(input));
  assert.equal(calls, 0);
});
test('scoped sessions reject cross-scenario reads, writes and checkpoints', () => {
  const h = createHarness('unit-scope');
  const session = new ScopedSnapshotSession(h.scope, h.store.checkpoints(h.scope));
  const key = { scope: { ...h.scope, scenarioId: 'other' }, namespace: 'clock', recordId: 'default' };
  assert.throws(() => session.load(key), { code: 'CONTEXT_MISMATCH' });
  assert.throws(() => session.compareAndSwap(key, null, {}), { code: 'CONTEXT_MISMATCH' });
  assert.throws(() => new ScopedSnapshotSession(key.scope, h.store.checkpoints(h.scope)), { code: 'CONTEXT_MISMATCH' });
});
test('closed transaction sessions cannot be reused or mutated after commit', () => {
  const h = createHarness('unit-closed');
  const session = new ScopedSnapshotSession(h.scope, []);
  session.close();
  assert.throws(() => session.entries(), { code: 'SESSION_CLOSED' });
  assert.throws(() => session.compareAndSwap({ scope: h.scope, namespace: 'one', recordId: 'one' }, null, {}), { code: 'SESSION_CLOSED' });
});
test('scoped sessions retain exact snapshot comparison and reject corrupt input', () => {
  const h = createHarness('unit-snapshot');
  const session = new ScopedSnapshotSession(h.scope, h.store.checkpoints(h.scope));
  const current = session.entries()[0];
  assert.throws(() => session.compareAndSwap(current.key, null, {}), { code: 'STALE_SNAPSHOT' });
  assert.throws(() => new ScopedSnapshotSession(h.scope, [{ ...current, digest: 'bad' }]), { code: 'CHECKPOINT_INVALID' });
});
test('persisted transactions and source blocks reconstruct existing marker modules', () => {
  const h = createHarness('unit-state');
  const tx = registerMarker(h, 'one', 'marker-one');
  const block = confirmMarker(h, tx, 'block-one', 'mock-root', '1');
  const session = new ScopedSnapshotSession(h.scope, h.store.checkpoints(h.scope));
  saveTransaction(session, h.scope, h.journal.get(tx.ref));
  saveBlock(session, h.scope, block);
  const state = decodeMarkerState(session, h.scope);
  assert.deepEqual(state.transactions, [h.journal.get(tx.ref)]);
  assert.deepEqual(state.blocks, [block]);
  assert.equal(state.projection.read().state.rows.length, 0);
  assert.equal(Object.hasOwn(rawBlock(state.blocks[0]).events[0], 'eventId'), false);
});
test('a validly checksummed transaction with an invented final status is rejected', () => {
  const h = createHarness('unit-invalid-journal');
  const tx = registerMarker(h, 'one', 'marker-one');
  const session = new ScopedSnapshotSession(h.scope, h.store.checkpoints(h.scope));
  saveTransaction(session, h.scope, { ...tx, status: 'confirmed' });
  assert.throws(() => decodeMarkerState(session, h.scope), { code: 'CHECKPOINT_INVALID' });
});
test('source records cannot manufacture an event without a matching intent and receipt', () => {
  const h = createHarness('unit-invalid-source');
  const block = confirmMarker(h, registerMarker(h, 'one', 'marker-one'), 'block-one', 'mock-root', '1');
  const session = new ScopedSnapshotSession(h.scope, h.store.checkpoints(h.scope));
  saveBlock(session, h.scope, block);
  assert.throws(() => decodeMarkerState(session, h.scope), { code: 'CHECKPOINT_INVALID' });
});

test('malformed persisted event arrays are validated before invoking array operations', () => {
  const h = createHarness('unit-malformed-source');
  const tx = registerMarker(h, 'one', 'marker-one');
  const block = confirmMarker(h, tx, 'block-one', 'mock-root', '1');
  for (const events of [null, {}, [null]]) {
    const session = new ScopedSnapshotSession(h.scope, h.store.checkpoints(h.scope));
    saveTransaction(session, h.scope, h.journal.get(tx.ref));
    saveBlock(session, h.scope, { ...block, events });
    assert.throws(() => decodeMarkerState(session, h.scope), { code: 'INVALID_INPUT' });
  }
});
