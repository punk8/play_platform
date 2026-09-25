import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { cloneHistory } from './index-participation-pages-fixtures.mjs';
import { configuration, stateFixture, storedRow, fakePgPool, testCredential, sha } from './fixed-participation-pg-fixtures.mjs';

// Keep the private error brand and both adapters in one module-loader graph.
const require = createRequire(import.meta.url);
const { PgFixedViewStore, migrateFixedViewDatabase } = require('../src/server/fixed-participation-pg/index.ts');
const { createFixedViewBinding, FixedParticipationViewService } = require('../src/server/fixed-participation-view/index.ts');
const { failureInfo } = require('../src/server/fixed-participation-view/errors.ts');

function safeError(status) {
  return error => {
    assert.equal(failureInfo(error)?.status, status);
    assert.doesNotMatch(String(error), /private|sensitive|provider\.example/);
    return true;
  };
}

test('PG01 constructing a fixed-view store never connects migrates or closes its supplied pool', () => {
  let calls = 0;
  const pool = { connect() { calls++; throw Error('private connection'); }, end() { calls++; } };
  assert.ok(new PgFixedViewStore(pool, configuration()));
  assert.equal(calls, 0);
});

test('PG02 invalid constructor configuration fails safely before connecting', () => {
  let calls = 0;
  const pool = { connect() { calls++; throw Error('private connection'); } };
  for (const config of [undefined, null, {}, [], { ...configuration(), maxGrants: 0 }]) {
    assert.throws(() => new PgFixedViewStore(pool, config), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private|sensitive/);
      return true;
    });
  }
  assert.equal(calls, 0);
});

test('PG03 a mismatched full binding is rejected before any database connection', async () => {
  let calls = 0;
  const pool = { async connect() { calls++; throw Error('private connection'); } };
  const config = configuration(), store = new PgFixedViewStore(pool, config);
  const other = { ...config, realmId: 'different-realm' };
  await assert.rejects(store.transact(createFixedViewBinding(other), 'observe', () => null), safeError('binding-mismatch'));
  assert.equal(calls, 0);
});

test('PG04 connection failure is a safe shared storage error without running work', async () => {
  let calls = 0, workCalls = 0;
  const pool = { async connect() { calls++; throw Error('private provider.example connection'); } };
  const config = configuration(), store = new PgFixedViewStore(pool, config);
  await assert.rejects(store.transact(createFixedViewBinding(config), 'observe', () => { workCalls++; return null; }), safeError('storage-failure'));
  assert.equal(calls, 1); assert.equal(workCalls, 0);
});

test('PG05 failed grant allocation cannot disclose an unusable credential', async () => {
  const store = new PgFixedViewStore({ async connect() { throw Error('private database'); } }, configuration());
  const result = await store.issueTestGrant('alice');
  assert.equal(result.status, 'storage-failure');
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.executionKind, 'simulated-fixed-participation-view');
  assert.deepEqual(Object.keys(result).sort(), ['executionKind', 'reason', 'schemaVersion', 'status']);
  assert.ok(Object.isFrozen(result));
  assert.doesNotMatch(JSON.stringify(result), /private|credential|sensitive/);
});

test('PG06 migration connection failure is safe and does not retry implicitly', async () => {
  let calls = 0;
  const pool = { async connect() { calls++; throw Error('private migration connection'); } };
  await assert.rejects(migrateFixedViewDatabase(pool), error => {
    assert.ok(error instanceof Error); assert.doesNotMatch(error.message, /private|sensitive/); return true;
  });
  assert.equal(calls, 1);
});

test('PG07 incorrect database or application role refuses work and never writes', async () => {
  for (const identity of [[], [{ db: 'other', role: 'play402_app' }], [{ db: 'play402_local', role: 'play402_owner' }],
    [{ db: 'play402_local', role: 'play402_app' }, { db: 'play402_local', role: 'play402_app' }]]) {
    const config = configuration(), pool = fakePgPool({ identity }); let workCalls = 0;
    await assert.rejects(new PgFixedViewStore(pool, config).transact(createFixedViewBinding(config), 'observe', () => { workCalls++; return null; }), safeError('storage-failure'));
    assert.equal(workCalls, 0);
    assert.equal(pool.calls.some(call => call.kind === 'insert' || call.kind === 'update'), false);
    assert.equal(pool.releases.length, 1);
  }
});

test('PG08 missing realm reads and unauthorized service calls do not allocate empty rows or global slots', async () => {
  const config = configuration(), pool = fakePgPool(), store = new PgFixedViewStore(pool, config);
  const observed = await store.transact(createFixedViewBinding(config), 'observe', state => ({ sequence: state.sequence, grants: state.grants.length }));
  assert.deepEqual(observed, { sequence: 0, grants: 0 }); assert.ok(Object.isFrozen(observed));
  assert.equal(pool.shared.row, null);
  assert.equal(pool.calls.some(call => ['slots', 'insert', 'update'].includes(call.kind)), false);
  const service = new FixedParticipationViewService(store, config), handle = stateFixture().handle;
  const result = await service.observe(testCredential, handle);
  assert.equal(result.status, 'unauthorized');
  assert.equal(pool.shared.row, null);
  assert.equal(pool.calls.some(call => ['slots', 'insert', 'update'].includes(call.kind)), false);
});

test('PG09 existing read uses server-side TEXT byte gating and neither writes nor advances revision', async () => {
  const fixture = stateFixture(), row = storedRow(fixture.state, '27'), pool = fakePgPool({ row });
  const store = new PgFixedViewStore(pool, fixture.config), service = new FixedParticipationViewService(store, fixture.config);
  const result = await service.read(testCredential, fixture.handle, 1);
  assert.equal(result.status, 'page');
  assert.deepEqual(result.page.items.map(item => item.sourceRecordId), ['source-row-two']);
  assert.equal(result.sourceCoverage, 'unverified');
  for (const query of pool.calls.filter(call => call.kind === 'read')) {
    assert.match(query.sql, /case\s+when\s+octet_length\(state_text\)\s*<=\s*\$2/i);
    assert.deepEqual(query.parameters, [fixture.config.realmId, fixture.config.maxStateBytes]);
  }
  assert.deepEqual(pool.shared.row, row);
  assert.equal(pool.calls.some(call => call.kind === 'insert' || call.kind === 'update'), false);
});

test('PG10 database revision is separate from identity sequence and conditional writes use the previous revision', async () => {
  const fixture = stateFixture(), pool = fakePgPool({ row: storedRow(fixture.state, '27') });
  const result = await new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', state => {
    state.sequence++; return { sequence: state.sequence };
  });
  assert.deepEqual(result, { sequence: 3 });
  const update = pool.calls.find(call => call.kind === 'update');
  assert.equal(update.parameters[0], 28);
  assert.equal(update.parameters[3], fixture.config.realmId);
  assert.equal(update.parameters[4], fixture.binding.digest);
  assert.equal(String(update.parameters[5]), '27');
  assert.match(update.sql, /where\s+realm_id\s*=\s*\$4\s+and\s+config_digest\s*=\s*\$5\s+and\s+revision\s*=\s*\$6/i);
  assert.equal(pool.shared.row.revision, '28');
  assert.equal(JSON.parse(pool.shared.row.state_text).sequence, 3);
});

test('PG11 new grant allocation chooses the smallest free physical slot under a separate global lock', async () => {
  const config = configuration(), pool = fakePgPool({ slots: [1, 3, 4] });
  const result = await new PgFixedViewStore(pool, config).issueTestGrant('alice');
  assert.equal(result.status, 'granted');
  const kinds = pool.calls.map(call => call.kind), insert = pool.calls.find(call => call.kind === 'insert');
  assert.equal(insert.parameters[0], 2); assert.equal(insert.parameters[3], 1);
  assert.ok(kinds.indexOf('slots') < kinds.indexOf('insert'));
  const locks = pool.calls.filter(call => call.kind === 'lock');
  assert.equal(locks.length, 2); assert.notDeepEqual(locks[0].parameters, locks[1].parameters);
  assert.equal(pool.shared.row.state_digest, sha(pool.shared.row.state_text));
  assert.equal(pool.shared.row.state_text.includes(result.credential), false);
});

test('PG12 full global slot capacity fails without insertion eviction or deletion', async () => {
  const pool = fakePgPool({ slots: Array.from({ length: 128 }, (_, index) => index + 1) });
  const result = await new PgFixedViewStore(pool, configuration()).issueTestGrant('alice');
  assert.equal(result.status, 'capacity'); assert.equal('credential' in result, false);
  assert.equal(pool.calls.some(call => call.kind === 'insert' || call.kind === 'update'), false);
  assert.equal(pool.shared.row, null);
  assert.ok(pool.calls.some(call => call.kind === 'rollback'));
});

test('PG13 malformed duplicate or out-of-range allocation slots fail closed', async () => {
  for (const slots of [[0], [129], ['1'], [1, 1], [1.5], [null], Array.from({ length: 129 }, (_, index) => index + 1)]) {
    const pool = fakePgPool({ slots });
    const result = await new PgFixedViewStore(pool, configuration()).issueTestGrant('alice');
    assert.notEqual(result.status, 'granted'); assert.equal('credential' in result, false);
    assert.equal(pool.calls.some(call => call.kind === 'insert'), false);
  }
});

test('PG14 an empty retained realm remains bound and cannot be reinitialized under changed configuration', async () => {
  const fixture = stateFixture({ empty: true }), row = storedRow(fixture.state, '19'), pool = fakePgPool({ row });
  const changed = { ...fixture.config, maxGrants: fixture.config.maxGrants + 1 };
  await assert.rejects(new PgFixedViewStore(pool, changed).transact(createFixedViewBinding(changed), 'observe', () => null), safeError('binding-mismatch'));
  assert.deepEqual(pool.shared.row, row);
  assert.equal(pool.calls.some(call => ['slots', 'insert', 'update'].includes(call.kind)), false);
});

test('PG15 corrupt stored types digests and unsafe revisions are rejected before work', async () => {
  const fixture = stateFixture(), original = storedRow(fixture.state);
  for (const mutate of [
    row => { row.state_text = null; }, row => { row.state_text = {}; },
    row => { row.state_digest = 'f'.repeat(64); }, row => { row.state_digest = 'BAD'; },
    row => { row.revision = '0'; }, row => { row.revision = '01'; },
    row => { row.revision = '9007199254740992'; }, row => { row.revision = 1; },
    row => { row.realm_slot = 0; }, row => { row.realm_slot = 129; },
  ]) {
    const row = cloneHistory(original); mutate(row); const pool = fakePgPool({ row }); let calls = 0;
    await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', () => { calls++; return null; }), error => {
      assert.ok(failureInfo(error)); assert.doesNotMatch(String(error), /private|source-row-/); return true;
    });
    assert.equal(calls, 0);
    assert.equal(pool.calls.some(call => call.kind === 'update'), false);
  }
});

test('PG16 matching checksum does not bless noncanonical JSON or corrupted nested history', async () => {
  const fixture = stateFixture(), original = storedRow(fixture.state);
  const texts = [
    ` ${original.state_text}`, JSON.stringify(JSON.parse(original.state_text), null, 2),
    original.state_text.replace('"sequence":2', '"sequence":1,"sequence":2'),
    original.state_text.replace('"sequence":2', '"sequence":2.0'),
    original.state_text.replace('source-row-one', 'changed-source-row'),
    original.state_text.replace('"bindingDigest":"', '"bindingDigest":"wrong-'),
  ];
  for (const state_text of texts) {
    assert.notEqual(state_text, original.state_text);
    const pool = fakePgPool({ row: { ...original, state_text, state_digest: sha(state_text) } }); let calls = 0;
    await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', () => { calls++; return null; }));
    assert.equal(calls, 0);
  }
});

test('PG17 JavaScript JSON escaped lone surrogates and pending null characters survive TEXT round trips', async () => {
  for (const marker of ['pending-\ud800', 'pending-\u0000']) {
    const input = stateFixture().input; input.expected.reference.domainId = marker;
    const fixture = stateFixture({ input, pending: true }), row = storedRow(fixture.state), pool = fakePgPool({ row });
    const result = await new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', state => state.grants[0].views[0].expected.reference.domainId);
    assert.equal(result, marker);
    assert.equal(pool.shared.row.state_text, row.state_text);
  }
});

test('PG18 excess returned text bytes and inconsistent database row counts fail closed', async () => {
  const fixture = stateFixture(), row = storedRow(fixture.state);
  const text = ' '.repeat(fixture.config.maxStateBytes + 1);
  for (const options of [
    { row: { ...row, state_text: text, state_digest: sha(text) } },
    { readRows: [row, row] }, { row, readRowCount: 0 },
  ]) {
    const pool = fakePgPool(options); let calls = 0;
    await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', () => { calls++; return null; }));
    assert.equal(calls, 0);
  }
});

test('PG19 exhausted revision allows reads but cannot wrap or reset on a write', async () => {
  const fixture = stateFixture(), row = storedRow(fixture.state, String(Number.MAX_SAFE_INTEGER)), pool = fakePgPool({ row });
  const store = new PgFixedViewStore(pool, fixture.config);
  assert.equal(await store.transact(fixture.binding, 'observe', state => state.sequence), 2);
  await assert.rejects(store.transact(fixture.binding, 'observe', state => { state.sequence++; return null; }), safeError('capacity'));
  assert.deepEqual(pool.shared.row, row);
  assert.equal(pool.calls.some(call => call.kind === 'update'), false);
});

test('PG20 conditional writes require exactly one returned row and otherwise roll back', async () => {
  const fixture = stateFixture(), row = storedRow(fixture.state);
  for (const writeResult of [{ rows: [], rowCount: 0 }, { rows: [{ revision: '2' }], rowCount: 0 },
    { rows: [{ revision: '2' }, { revision: '2' }], rowCount: 2 }]) {
    const pool = fakePgPool({ row, writeResult });
    await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', state => { state.sequence++; return null; }));
    assert.deepEqual(pool.shared.row, row);
    assert.ok(pool.calls.some(call => call.kind === 'rollback'));
    assert.equal(pool.calls.some(call => call.kind === 'commit'), false);
  }
});

test('PG21 precommit database failure rolls back and releases normally unless rollback itself fails', async () => {
  const fixture = stateFixture(), row = storedRow(fixture.state);
  for (const rollbackFails of [false, true]) {
    const pool = fakePgPool({ row, failAt: 'update', rollbackFails });
    await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', state => { state.sequence++; return null; }), safeError('storage-failure'));
    assert.deepEqual(pool.shared.row, row);
    assert.equal(pool.calls.filter(call => call.kind === 'rollback').length, 1);
    assert.deepEqual(pool.releases, [rollbackFails]);
  }
});

test('PG22 write COMMIT response loss is shared outcome-unknown and discards without rollback or retry', async () => {
  const fixture = stateFixture(), pool = fakePgPool({ row: storedRow(fixture.state), failAt: 'commit' });
  await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', state => { state.sequence++; return null; }), safeError('outcome-unknown'));
  assert.equal(pool.connects, 1); assert.deepEqual(pool.releases, [true]);
  assert.equal(pool.calls.some(call => call.kind === 'rollback'), false);
  assert.equal(pool.calls.filter(call => call.kind === 'update').length, 1);
  assert.equal(JSON.parse(pool.shared.row.state_text).sequence, 3);
});

test('PG23 read-only COMMIT failure is storage-failure rather than unknown write', async () => {
  const fixture = stateFixture(), pool = fakePgPool({ row: storedRow(fixture.state), failAt: 'commit' });
  await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', state => state.sequence), safeError('storage-failure'));
  assert.deepEqual(pool.releases, [true]);
  assert.equal(pool.calls.some(call => call.kind === 'rollback' || call.kind === 'update'), false);
});

test('PG24 grant COMMIT uncertainty never returns a credential or silently issues another grant', async () => {
  const pool = fakePgPool({ failAt: 'commit' }), result = await new PgFixedViewStore(pool, configuration()).issueTestGrant('alice');
  assert.equal(result.status, 'outcome-unknown');
  assert.deepEqual(Object.keys(result).sort(), ['executionKind', 'reason', 'schemaVersion', 'status']);
  assert.equal(pool.connects, 1); assert.deepEqual(pool.releases, [true]);
  assert.equal(JSON.parse(pool.shared.row.state_text).grants.length, 1);
  assert.equal(pool.calls.filter(call => call.kind === 'insert').length, 1);
});

test('PG25 service reserve preserves the attempted handle on unknown database commit', async () => {
  const fixture = stateFixture(), pool = fakePgPool({ row: storedRow(fixture.state), failAt: 'commit' });
  const store = new PgFixedViewStore(pool, fixture.config), service = new FixedParticipationViewService(store, fixture.config);
  const result = await service.reserve(testCredential, { viewId: 'another-view', queryId: 'query-one' }, fixture.input.expected);
  assert.equal(result.status, 'outcome-unknown');
  assert.equal(result.handle.viewId, 'another-view'); assert.equal(result.handle.generation, 3);
  const durable = JSON.parse(pool.shared.row.state_text);
  assert.deepEqual(durable.grants[0].views.find(view => view.handle.viewId === 'another-view').handle, result.handle);
});

test('PG26 staged state and return values are detached before the first database write await', async () => {
  const fixture = stateFixture(); let staged, returned;
  const pool = fakePgPool({ row: storedRow(fixture.state), beforeWrite() {
    staged.sequence = 999; staged.grants.length = 0; returned.values.push('changed');
  } });
  const result = await new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', state => {
    staged = state; state.sequence++; returned = { values: ['original'] }; return returned;
  });
  assert.deepEqual(result, { values: ['original'] }); assert.ok(Object.isFrozen(result.values));
  assert.equal(JSON.parse(pool.shared.row.state_text).sequence, 3);
  assert.equal(JSON.parse(pool.shared.row.state_text).grants.length, 1);
});

test('PG27 asynchronous callbacks reject safely without unhandled rejection or writes', async () => {
  const fixture = stateFixture();
  for (const work of [async state => { state.sequence++; throw Error('private asynchronous work'); },
    state => { state.sequence++; return Promise.reject(Error('private rejected work')); }]) {
    const pool = fakePgPool({ row: storedRow(fixture.state) });
    await assert.rejects(new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'observe', work));
    assert.equal(pool.calls.some(call => call.kind === 'update'), false);
    assert.ok(pool.calls.some(call => call.kind === 'rollback'));
  }
  await new Promise(resolve => setImmediate(resolve));
});

test('PG28 runtime writes only the approved schema and uses parameters for all state values', async () => {
  const fixture = stateFixture(), pool = fakePgPool({ row: storedRow(fixture.state) });
  await new PgFixedViewStore(pool, fixture.config).transact(fixture.binding, 'revoke', state => { state.grants.length = 0; return null; });
  for (const call of pool.calls) {
    assert.doesNotMatch(call.sql, /play402_local_v1|play402_read_access_v1|\b(?:drop|delete|truncate|alter\s+role)\b/i);
    assert.equal(call.sql.includes(testCredential), false);
    assert.equal(call.sql.includes('source-row-one'), false);
  }
  assert.equal(pool.shared.row.revision, '2');
  assert.equal(JSON.parse(pool.shared.row.state_text).sequence, 2);
  assert.deepEqual(JSON.parse(pool.shared.row.state_text).grants, []);
});

test('PG29 a missing realm can only be allocated by actual new-grant assembly', async () => {
  const fixture = stateFixture();
  for (const [operation, mutate] of [
    ['observe', state => Object.assign(state, cloneHistory(fixture.state))],
    ['issue-test-grant', state => { state.sequence++; }],
  ]) {
    const pool = fakePgPool(), store = new PgFixedViewStore(pool, fixture.config);
    await assert.rejects(store.transact(fixture.binding, operation, state => { mutate(state); return null; }));
    assert.equal(pool.shared.row, null);
    assert.equal(pool.calls.some(call => call.kind === 'insert'), false);
  }
});
