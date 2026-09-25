import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { LocalStorageError } from '../src/server/local-pg/errors.ts';
import { LocalViewFailure } from '../src/server/local-view/service.ts';
import { PgReadAccessStore } from '../src/server/local-read-adapter/pg-store.ts';
import { createAccessBinding, encodeAccessState } from '../src/server/local-read-adapter/state.ts';
import { testCode, viewHarness } from './local-view-fixtures.mjs';

const harness = await viewHarness(false);
const binding = createAccessBinding(harness.metadata, testCode, { realmId: 'store-unit-test', limits: {
  maxSessions: 2, maxViews: 2, maxPages: 4, maxSnapshotBytes: 8192, maxStateBytes: 16384,
} });
harness.service.close();
const emptyState = () => ({ schemaVersion: 1, grants: [] });
const grant = () => ({ tokenDigest: 'b'.repeat(64), slots: [] });
const persisted = (state = emptyState(), revision = '0', configDigest = binding.digest) => ({
  config_digest: configDigest, revision, state: JSON.parse(encodeAccessState(state, binding)),
});
const writeKinds = new Set(['insert', 'update']);

function fakePool({ row = null, identity = [{ db: 'play402_local', role: 'play402_app' }],
  failAt, rollbackFails = false, connectFails = false, conflict = false, beforeWrite,
  rowCountOverride, extraRow = false } = {}) {
  const calls = [], releases = [];
  let connects = 0;
  const pool = {
    calls, releases,
    get connects() { return connects; },
    async connect() {
      connects += 1;
      if (connectFails) throw new Error('Private driver connection details.');
      return {
        async query(sql, parameters) {
          const kind = sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' ? sql
            : sql.startsWith('select current_database') ? 'identity'
              : sql.startsWith('select pg_advisory') ? 'lock'
                : sql.startsWith('select config_digest') ? 'select'
                  : sql.startsWith('insert into') ? 'insert'
                    : sql.startsWith('update ') ? 'update' : 'unknown';
          calls.push({ kind, sql, parameters });
          if (kind === failAt || (kind === 'ROLLBACK' && rollbackFails)) throw new Error('Private driver SQL details.');
          if (kind === 'identity') return { rowCount: identity.length, rows: identity };
          if (kind === 'select') {
            let copy = row === null ? null : structuredClone(row);
            if (copy && Buffer.byteLength(JSON.stringify(copy.state), 'utf8') > parameters[1]) copy.state = null;
            const rows = copy ? extraRow ? [copy, copy] : [copy] : [];
            return { rowCount: rowCountOverride ?? rows.length, rows };
          }
          if (writeKinds.has(kind)) {
            if (beforeWrite) await beforeWrite({ kind, sql, parameters });
            return { rowCount: conflict ? 0 : 1, rows: conflict ? [] : [{ revision: kind === 'insert' ? '0' : String(parameters[0]) }] };
          }
          assert.notEqual(kind, 'unknown', 'Unexpected SQL is not accepted by this fake.');
          return { rowCount: 0, rows: [] };
        },
        release(discard) { releases.push(discard); },
      };
    },
  };
  return pool;
}

function safeStorage(error) {
  assert.ok(error instanceof LocalStorageError);
  assert.equal(error.code, 'STORAGE_FAILURE');
  assert.doesNotMatch(error.message, /Private driver/);
  assert.equal(error.cause, undefined);
  return true;
}

test('read access store validates local app identity before accessing its realm', async () => {
  for (const identity of [[], [{ db: 'another_database', role: 'play402_app' }],
    [{ db: 'play402_local', role: 'play402_owner' }],
    [{ db: 'play402_local', role: 'play402_app' }, { db: 'play402_local', role: 'play402_app' }]]) {
    const pool = fakePool({ identity });
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, () => assert.fail('Callback must not run.')), safeStorage);
    assert.deepEqual(pool.calls.map(call => call.kind), ['BEGIN', 'identity', 'ROLLBACK']);
    assert.deepEqual(pool.releases, [false]);
  }
});

test('read access store rejects invalid binding keys, digests, and byte limits before connecting', async () => {
  const badBindings = [
    { ...binding, key: '' }, { ...binding, key: 'x'.repeat(2049) }, { ...binding, key: null },
    { ...binding, digest: '0'.repeat(63) }, { ...binding, digest: 'G'.repeat(64) },
    ...[0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER].map(maxStateBytes => ({ ...binding,
      limits: { ...binding.limits, maxStateBytes } })),
  ];
  for (const invalid of badBindings) {
    const pool = fakePool();
    await assert.rejects(new PgReadAccessStore(pool).transact(invalid, () => assert.fail('Callback must not run.')), safeStorage);
    assert.equal(pool.connects, 0);
    assert.deepEqual(pool.calls, []);
  }
});

test('read access store performs unchanged or empty reads without inserting or incrementing revision', async () => {
  for (const row of [null, persisted(), persisted(emptyState(), String(Number.MAX_SAFE_INTEGER))]) {
    const pool = fakePool({ row });
    const value = await new PgReadAccessStore(pool).transact(binding, state => state.grants.length);
    assert.equal(value, 0);
    assert.deepEqual(pool.calls.map(call => call.kind), ['BEGIN', 'identity', 'lock', 'select', 'COMMIT']);
    const lock = createHash('sha256').update(`play402-read-access-v1:${binding.key}`).digest().readBigInt64BE().toString();
    assert.deepEqual(pool.calls.find(call => call.kind === 'lock').parameters, [lock]);
    const selected = pool.calls.find(call => call.kind === 'select');
    assert.match(selected.sql, /case when octet_length\(state::text\) <= \$2 then state else null end as state/);
    assert.deepEqual(selected.parameters, [binding.key, binding.limits.maxStateBytes * 2]);
    assert.deepEqual(pool.releases, [false]);
  }
});

test('read access store inserts one new realm with staged canonical state and no unrelated SQL', async () => {
  const pool = fakePool();
  assert.equal(await new PgReadAccessStore(pool).transact(binding, state => {
    state.grants.push(grant());
    return 'saved';
  }), 'saved');
  assert.deepEqual(pool.calls.map(call => call.kind), ['BEGIN', 'identity', 'lock', 'select', 'insert', 'COMMIT']);
  const inserted = pool.calls.find(call => call.kind === 'insert');
  assert.deepEqual(inserted.parameters, [binding.key, binding.digest,
    encodeAccessState({ schemaVersion: 1, grants: [grant()] }, binding)]);
  assert.match(inserted.sql, /on conflict do nothing returning revision/);
  assert.deepEqual(pool.releases, [false]);
});

test('read access store updates only the matching realm configuration and original safe revision', async () => {
  const pool = fakePool({ row: persisted(emptyState(), '12') });
  await new PgReadAccessStore(pool).transact(binding, state => state.grants.push(grant()));
  const updated = pool.calls.find(call => call.kind === 'update');
  assert.deepEqual(updated.parameters, [13, encodeAccessState({ schemaVersion: 1, grants: [grant()] }, binding),
    binding.key, binding.digest, 12]);
  assert.match(updated.sql, /where realm_key = \$3 and config_digest = \$4 and revision = \$5 returning revision/);
  assert.equal(pool.calls.at(-1).kind, 'COMMIT');
});

test('read access store rejects changed configuration, null, oversized, corrupt, or ambiguous persisted state', async () => {
  const cases = [
    { row: persisted(emptyState(), '0', 'f'.repeat(64)) },
    { row: { ...persisted(), state: null } },
    { row: { ...persisted(), state: { oversized: 'x'.repeat(binding.limits.maxStateBytes * 2) } } },
    { row: { ...persisted(), state: { schemaVersion: 1, grants: [] } } },
    { row: { ...persisted(), state: { ...persisted().state, checksum: 'f'.repeat(64) } } },
    { row: persisted(), rowCountOverride: 0 },
    { row: persisted(), extraRow: true },
  ];
  for (const options of cases) {
    const pool = fakePool(options);
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, () => assert.fail('Callback must not run.')), safeStorage);
    assert.equal(pool.calls.at(-1).kind, 'ROLLBACK');
    assert.ok(pool.calls.every(call => !writeKinds.has(call.kind) && call.kind !== 'COMMIT'));
    assert.deepEqual(pool.releases, [false]);
  }
});

test('read access store rejects malformed revisions and exhausted writes without modifying stored data', async () => {
  for (const revision of ['-1', '01', '1.5', '9007199254740992', 'x', 1, null]) {
    const pool = fakePool({ row: persisted(emptyState(), revision) });
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, () => assert.fail('Callback must not run.')), safeStorage);
    assert.equal(pool.calls.at(-1).kind, 'ROLLBACK');
  }
  const exhausted = fakePool({ row: persisted(emptyState(), String(Number.MAX_SAFE_INTEGER)) });
  await assert.rejects(new PgReadAccessStore(exhausted).transact(binding, state => state.grants.push(grant())),
    error => error instanceof LocalStorageError && error.code === 'CAPACITY_EXCEEDED');
  assert.ok(exhausted.calls.every(call => !writeKinds.has(call.kind)));
  assert.equal(exhausted.calls.at(-1).kind, 'ROLLBACK');
});

test('read access store rejects synchronous callback contract violations without persisting their mutations', async () => {
  for (const result of [Promise.resolve('later'), Promise.reject(new Error('Private asynchronous callback.')),
    { then: resolve => resolve('thenable') }]) {
    const pool = fakePool();
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, state => {
      state.grants.push(grant());
      return result;
    }), safeStorage);
    assert.ok(pool.calls.every(call => !writeKinds.has(call.kind)));
    assert.equal(pool.calls.at(-1).kind, 'ROLLBACK');
  }
});

test('read access store preserves safe view failures but sanitizes arbitrary callback errors', async () => {
  const safeFailure = new LocalViewFailure('ACCESS_DENIED', 403);
  for (const error of [safeFailure, new Error('Private driver and callback details.')]) {
    const pool = fakePool();
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, state => {
      state.grants.push(grant());
      throw error;
    }), error === safeFailure ? actual => actual === safeFailure : safeStorage);
    assert.ok(pool.calls.every(call => !writeKinds.has(call.kind)));
    assert.equal(pool.calls.at(-1).kind, 'ROLLBACK');
  }
});

test('read access store rolls back precommit failures and conflicts without retrying', async () => {
  for (const failAt of ['BEGIN', 'identity', 'lock', 'select', 'insert', 'update']) {
    const pool = fakePool({ failAt, row: failAt === 'update' ? persisted() : null });
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, state => state.grants.push(grant())), safeStorage);
    assert.equal(pool.calls.at(-1).kind, 'ROLLBACK');
    assert.equal(pool.calls.filter(call => call.kind === failAt).length, 1);
    assert.ok(pool.calls.every(call => call.kind !== 'COMMIT'));
    assert.deepEqual(pool.releases, [false]);
  }
  for (const row of [null, persisted()]) {
    const pool = fakePool({ row, conflict: true });
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, state => state.grants.push(grant())), safeStorage);
    assert.equal(pool.calls.at(-1).kind, 'ROLLBACK');
    assert.equal(pool.calls.filter(call => writeKinds.has(call.kind)).length, 1);
    assert.ok(pool.calls.every(call => call.kind !== 'COMMIT'));
  }
});

test('read access store reports unknown write commit and discards the connection without rollback or retry', async () => {
  for (const row of [null, persisted()]) {
    const pool = fakePool({ row, failAt: 'COMMIT' });
    await assert.rejects(new PgReadAccessStore(pool).transact(binding, state => state.grants.push(grant())), error => {
      assert.ok(error instanceof LocalStorageError);
      assert.equal(error.code, 'WRITE_OUTCOME_UNKNOWN');
      assert.doesNotMatch(error.message, /Private driver/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(pool.calls.at(-1).kind, 'COMMIT');
    assert.ok(pool.calls.every(call => call.kind !== 'ROLLBACK'));
    assert.equal(pool.calls.filter(call => call.kind === 'COMMIT').length, 1);
    assert.equal(pool.calls.filter(call => writeKinds.has(call.kind)).length, 1);
    assert.deepEqual(pool.releases, [true]);
    assert.equal(pool.connects, 1);
  }
});

test('read access store reports read-only commit failure as storage failure and still discards the connection', async () => {
  const pool = fakePool({ failAt: 'COMMIT' });
  await assert.rejects(new PgReadAccessStore(pool).transact(binding, state => state.grants.length), safeStorage);
  assert.equal(pool.calls.at(-1).kind, 'COMMIT');
  assert.ok(pool.calls.every(call => call.kind !== 'ROLLBACK' && !writeKinds.has(call.kind)));
  assert.deepEqual(pool.releases, [true]);
});

test('read access store sanitizes connection failures and discards failed rollback connections', async () => {
  const disconnected = fakePool({ connectFails: true });
  await assert.rejects(new PgReadAccessStore(disconnected).transact(binding, () => undefined), safeStorage);
  assert.deepEqual(disconnected.calls, []);
  assert.deepEqual(disconnected.releases, []);
  const rollbackFailure = fakePool({ failAt: 'insert', rollbackFails: true });
  await assert.rejects(new PgReadAccessStore(rollbackFailure).transact(binding, state => state.grants.push(grant())), safeStorage);
  assert.equal(rollbackFailure.calls.at(-1).kind, 'ROLLBACK');
  assert.deepEqual(rollbackFailure.releases, [true]);
});

test('read access store stages immutable JSON before an awaited insert even when callback state is retained', async () => {
  let captured;
  const pool = fakePool({ beforeWrite: async ({ parameters }) => {
    const staged = parameters[2];
    await Promise.resolve();
    captured.grants[0].tokenDigest = 'c'.repeat(64);
    captured.grants.push({ tokenDigest: 'd'.repeat(64), slots: [] });
    assert.equal(parameters[2], staged);
    assert.deepEqual(JSON.parse(staged).grants, [grant()]);
  } });
  const result = await new PgReadAccessStore(pool).transact(binding, state => {
    captured = state;
    state.grants.push(grant());
    return 'staged';
  });
  assert.equal(result, 'staged');
  assert.equal(captured.grants.length, 2);
  assert.equal(pool.calls.at(-1).kind, 'COMMIT');
  assert.deepEqual(JSON.parse(pool.calls.find(call => call.kind === 'insert').parameters[2]).grants, [grant()]);
});
