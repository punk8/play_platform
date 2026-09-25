import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { before, after } from 'node:test';
import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgFixedViewStore } from '../../src/server/fixed-participation-pg/index.ts';
import { FixedParticipationViewService, createFixedViewBinding } from '../../src/server/fixed-participation-view/index.ts';
import { cloneHistory } from '../index-participation-pages-fixtures.mjs';
import { realmNames, fixedPgFixture, expectStatus, expectFailure, pauseFixedPort, fixedPageInChild } from './fixed-participation-fixtures.mjs';

let pool, otherPool, appConfig;
const serial = (name, work) => test(name, { concurrency: false, timeout: 30000 }, work);
const hash = value => createHash('sha256').update(value).digest('hex');

async function savedRealm(config, target = pool) {
  const result = await target.query('select realm_slot, config_digest, revision, state_digest, state_text from play402_fixed_views_v1.view_states where realm_id = $1', [config.realmId]);
  assert.ok(result.rows.length <= 1);
  return result.rows[0];
}

async function assertAvailable(config) {
  const saved = await savedRealm(config);
  if (!saved) return;
  assert.equal(saved.config_digest, createFixedViewBinding(config).digest, 'An approved test realm has an unexpected configuration; no repair is permitted.');
  assert.equal(hash(saved.state_text), saved.state_digest, 'An approved test realm has unexpected stored data; no repair is permitted.');
  const state = JSON.parse(saved.state_text);
  assert.ok(Array.isArray(state.grants));
  assert.equal(state.grants.length, 0, 'An approved test realm contains pre-existing grants; no automatic cleanup is permitted.');
}

before(async () => {
  appConfig = await readLocalConfig();
  pool = createLocalPool(appConfig); otherPool = createLocalPool(appConfig);
  const identity = await pool.query('select current_database() as db, current_user as role');
  assert.deepEqual(identity.rows, [{ db: 'play402_local', role: 'play402_app' }]);
  const schema = await pool.query("select to_regclass('play402_fixed_views_v1.view_states')::text as name");
  assert.equal(schema.rows[0].name, 'play402_fixed_views_v1.view_states', 'The separately authorized migration must already be applied.');
  for (const kind of Object.keys(realmNames)) await assertAvailable(fixedPgFixture(kind).config);
});

after(async () => {
  try {
    if (pool) for (const kind of Object.keys(realmNames)) await assertAvailable(fixedPgFixture(kind).config);
  } finally { await Promise.all([pool?.end(), otherPool?.end()]); }
});

async function fixture(t, kind = 'main', issue = true) {
  const { input, config } = fixedPgFixture(kind);
  await assertAvailable(config);
  const store = new PgFixedViewStore(pool, config), service = new FixedParticipationViewService(store, config);
  const otherStore = new PgFixedViewStore(otherPool, config), other = new FixedParticipationViewService(otherStore, config);
  const owned = [];
  const own = result => { expectStatus(result, 'granted'); owned.push(result); return result; };
  t.after(async () => {
    // These explicit lifecycle revocations target only credentials issued by this test invocation.
    const lifecycle = new FixedParticipationViewService(new PgFixedViewStore(otherPool, config), config);
    try {
      for (const grant of owned) {
        const result = await lifecycle.revoke(grant.credential);
        assert.ok(result.status === 'revoked' || result.status === 'unauthorized', 'The owned test grant could not be lifecycle-revoked; no reset or retry was performed.');
      }
    } finally { lifecycle.close(); service.close(); other.close(); }
  });
  const grant = issue ? own(await store.issueTestGrant('alice')) : undefined;
  return { input, config, store, service, otherStore, other, grant, own };
}

async function reserve(h, viewId = 'view-one', target = h.service, expected = h.input.expected) {
  return expectStatus(await target.reserve(h.grant.credential, { viewId, queryId: 'query-one' }, expected), 'pending').handle;
}
async function ready(h, viewId = 'view-one') {
  const handle = await reserve(h, viewId);
  expectStatus(await h.service.publish(h.grant.credential, handle, h.input.packet), 'ready');
  return handle;
}

serial('PGV01 the pre-applied migration and effective new-schema permissions remain minimal', async () => {
  const migration = await pool.query('select version, digest from play402_fixed_views_v1.migrations');
  assert.equal(migration.rows.length, 1); assert.equal(migration.rows[0].version, 1);
  assert.match(migration.rows[0].digest, /^[a-f0-9]{64}$/);
  const version = await pool.query("select current_setting('server_version_num')::integer as server_version_num");
  assert.equal(version.rows.length, 1);
  assert.ok(Number.isSafeInteger(version.rows[0].server_version_num) && version.rows[0].server_version_num >= 100000);
  const privileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER',
    ...(version.rows[0].server_version_num >= 170000 ? ['MAINTAIN'] : [])];
  for (const [table, expected] of [
    ['view_states', new Set(['SELECT', 'INSERT', 'UPDATE'])], ['migrations', new Set(['SELECT'])],
  ]) {
    for (const privilege of privileges) {
      const result = await pool.query('select has_table_privilege(current_user, $1, $2) as allowed', [`play402_fixed_views_v1.${table}`, privilege]);
      assert.equal(result.rows[0].allowed, expected.has(privilege), `${table} ${privilege}`);
      const grantOption = await pool.query('select has_table_privilege(current_user, $1, $2) as allowed', [`play402_fixed_views_v1.${table}`, `${privilege} WITH GRANT OPTION`]);
      assert.equal(grantOption.rows[0].allowed, false, `${table} ${privilege} grant option`);
    }
  }
  const schema = await pool.query("select has_schema_privilege(current_user, 'play402_fixed_views_v1', 'USAGE') as usage, has_schema_privilege(current_user, 'play402_fixed_views_v1', 'CREATE') as creation");
  assert.deepEqual(schema.rows, [{ usage: true, creation: false }]);
  const publicAcl = await pool.query("select a.privilege_type from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a where n.nspname = 'play402_fixed_views_v1' and a.grantee = 0 union all select a.privilege_type from pg_class c join pg_namespace n on n.oid = c.relnamespace cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where n.nspname = 'play402_fixed_views_v1' and c.relname in ('migrations', 'view_states') and a.grantee = 0");
  assert.equal(publicAcl.rowCount, 0);
});

serial('PGV02 unauthorized observation does not allocate a missing realm or modify an existing empty one', async () => {
  const { config } = fixedPgFixture('main'), before = await savedRealm(config);
  const service = new FixedParticipationViewService(new PgFixedViewStore(pool, config), config);
  try {
    expectFailure(await service.observe('0'.repeat(64), { realmId: config.realmId, grantId: '1', accountId: 'alice',
      viewId: 'missing-view', queryId: 'query-one', generation: 2 }), 'unauthorized');
    assert.deepEqual(await savedRealm(config), before);
  } finally { service.close(); }
});

serial('PGV03 ready pages and independent evidence survive another pool and a fresh process', async t => {
  const h = await fixture(t), handle = await ready(h);
  const first = expectStatus(await h.service.read(h.grant.credential, handle, 0), 'page');
  const second = expectStatus(await h.other.read(h.grant.credential, handle, 1), 'page');
  assert.deepEqual(first.page.items.map(row => row.sourceRecordId), ['source-row-one']);
  assert.deepEqual(second.page.items.map(row => row.sourceRecordId), ['source-row-two']);
  h.service.close();
  h.input.packet.pages.length = 0;
  const child = expectStatus(await fixedPageInChild({ config: h.config, credential: h.grant.credential, handle,
    operation: 'read', pageIndex: 1 }), 'page');
  assert.deepEqual(child.page, second.page);
  assert.deepEqual(child.handle, handle);
  assert.equal(child.completion, 'supplied-chain-checked'); assert.equal(child.sourceCoverage, 'unverified');
});

serial('PGV04 pending survives a process boundary without claiming that history has already been published', async t => {
  const h = await fixture(t), handle = await reserve(h);
  const child = expectStatus(await fixedPageInChild({ config: h.config, credential: h.grant.credential, handle,
    operation: 'observe' }), 'pending');
  assert.equal('page' in child, false); assert.equal('encoded' in child, false);
  expectStatus(await h.other.publish(h.grant.credential, handle, h.input.packet), 'ready');
  expectStatus(await h.service.read(h.grant.credential, handle, 0), 'page');
});

serial('PGV05 reads observations and exact ready replay leave revision and stored bytes unchanged', async t => {
  const h = await fixture(t), handle = await ready(h), before = await savedRealm(h.config);
  for (const index of [0, 1, 0]) expectStatus(await h.other.read(h.grant.credential, handle, index), 'page');
  expectStatus(await h.other.observe(h.grant.credential, handle), 'ready');
  expectStatus(await h.other.publish(h.grant.credential, handle, cloneHistory(h.input.packet)), 'ready');
  assert.deepEqual(await savedRealm(h.config), before);
  assert.equal(before.state_text.includes(h.grant.credential), false);
  assert.equal(hash(before.state_text), before.state_digest);
});

serial('PGV06 refresh during paused publication prevents the old generation from becoming ready', async t => {
  const h = await fixture(t), old = await reserve(h), gate = pauseFixedPort(h.otherStore, 'publish');
  const delayed = new FixedParticipationViewService(gate.port, h.config);
  const pending = delayed.publish(h.grant.credential, old, h.input.packet);
  try {
    await gate.arrived;
    const next = expectStatus(await h.service.refresh(h.grant.credential, old, h.input.expected), 'pending').handle;
    gate.release(); expectFailure(await pending, 'stale');
    assert.ok(next.generation > old.generation);
    expectStatus(await h.other.observe(h.grant.credential, next), 'pending');
    expectFailure(await h.other.release(h.grant.credential, old), 'stale');
  } finally { gate.release(); delayed.close(); }
});

serial('PGV07 revocation across pools fences an already prepared publication', async t => {
  const h = await fixture(t), handle = await reserve(h), gate = pauseFixedPort(h.otherStore, 'publish');
  const delayed = new FixedParticipationViewService(gate.port, h.config);
  const pending = delayed.publish(h.grant.credential, handle, h.input.packet);
  try {
    await gate.arrived; expectStatus(await h.service.revoke(h.grant.credential), 'revoked');
    gate.release(); expectFailure(await pending, 'unauthorized');
    const child = await fixedPageInChild({ config: h.config, credential: h.grant.credential, handle, operation: 'observe' });
    expectFailure(child, 'unauthorized');
  } finally { gate.release(); delayed.close(); }
});

serial('PGV08 release and same-name recreation cannot let a delayed read disclose an obsolete page', async t => {
  const h = await fixture(t), old = await ready(h), gate = pauseFixedPort(h.otherStore, 'read-final');
  const delayed = new FixedParticipationViewService(gate.port, h.config);
  const pending = delayed.read(h.grant.credential, old, 1);
  try {
    await gate.arrived; expectStatus(await h.service.release(h.grant.credential, old), 'released');
    const next = await reserve(h);
    gate.release(); expectFailure(await pending, 'stale');
    assert.ok(next.generation > old.generation);
    expectStatus(await h.other.observe(h.grant.credential, next), 'pending');
  } finally { gate.release(); delayed.close(); }
});

serial('PGV09 independent pools have one winner for the last grant and last view without eviction', async t => {
  const h = await fixture(t, 'capacity', false);
  const issued = await Promise.all([h.store.issueTestGrant('alice'), h.otherStore.issueTestGrant('alice')]);
  assert.deepEqual(issued.map(result => result.status).sort(), ['capacity', 'granted']);
  h.grant = h.own(issued.find(result => result.status === 'granted'));
  const reserved = await Promise.all([
    h.service.reserve(h.grant.credential, { viewId: 'first', queryId: 'query-one' }, h.input.expected),
    h.other.reserve(h.grant.credential, { viewId: 'second', queryId: 'query-one' }, h.input.expected),
  ]);
  assert.deepEqual(reserved.map(result => result.status).sort(), ['capacity', 'pending']);
  const handle = reserved.find(result => result.status === 'pending').handle;
  expectStatus(await h.other.publish(h.grant.credential, handle, h.input.packet), 'ready');
  expectStatus(await h.service.read(h.grant.credential, handle, 0), 'page');
  const state = JSON.parse((await savedRealm(h.config)).state_text);
  assert.equal(state.grants.length, 1); assert.equal(state.grants[0].views.length, 1);
});

serial('PGV10 canonical TEXT preserves lone-surrogate symbols and escaped-null pending data', async t => {
  const h = await fixture(t, 'unicode'), handle = await ready(h);
  const saved = await savedRealm(h.config);
  assert.ok(saved.state_text.includes('\\ud800'));
  const result = expectStatus(await fixedPageInChild({ config: h.config, credential: h.grant.credential, handle,
    operation: 'read', pageIndex: 0 }), 'page');
  assert.equal(result.page.query.asset.symbol, 'U-\ud800');
  const expected = cloneHistory(h.input.expected); expected.testOnlyPendingValue = '\u0000';
  const pending = await reserve(h, 'escaped-null-pending', h.service, expected);
  expectStatus(await h.other.observe(h.grant.credential, pending), 'pending');
  const state = JSON.parse((await savedRealm(h.config)).state_text);
  assert.equal(state.grants[0].views.find(view => view.handle.viewId === 'escaped-null-pending').expected.testOnlyPendingValue, '\u0000');
  expectFailure(await h.other.publish(h.grant.credential, pending, h.input.packet), 'history-rejected');
  expectStatus(await h.service.release(h.grant.credential, pending), 'released');
});

serial('PGV11 real SQL constraints reject invalid new-state rows inside rollback-only transactions', async () => {
  const { config } = fixedPgFixture('main'), baseline = await savedRealm(config);
  assert.ok(baseline);
  const updates = [
    ['realm_slot = 0', [], '23514'], ['realm_slot = 129', [], '23514'],
    ["realm_id = 'invalid realm'", [], '23514'],
    ["config_digest = 'invalid'", [], '23514'], ["state_digest = repeat('A', 64)", [], '23514'],
    ['revision = 0', [], '23514'], ['revision = 9007199254740992', [], '23514'],
    ["state_text = ''", [], '23514'], ["state_text = repeat('x', 16777217)", [], '23514'],
    ['state_text = NULL', [], '23502'],
  ];
  for (const [set, parameters, code] of updates) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(client.query(`update play402_fixed_views_v1.view_states set ${set} where realm_id = $1`, [config.realmId, ...parameters]), error => error.code === code);
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assert.rejects(client.query('insert into play402_fixed_views_v1.view_states(realm_slot, realm_id, config_digest, revision, state_digest, state_text) select realm_slot, realm_id, config_digest, revision, state_digest, state_text from play402_fixed_views_v1.view_states where realm_id = $1', [config.realmId]), error => error.code === '23505');
  } finally { await client.query('ROLLBACK'); client.release(); }
  const duplicateRealm = await pool.connect();
  try {
    await duplicateRealm.query('BEGIN');
    // A distinct unused slot isolates the realm uniqueness constraint; this transaction never commits.
    await assert.rejects(duplicateRealm.query('insert into play402_fixed_views_v1.view_states(realm_slot, realm_id, config_digest, revision, state_digest, state_text) select (select min(candidate) from generate_series(1, 128) candidate where not exists (select 1 from play402_fixed_views_v1.view_states occupied where occupied.realm_slot = candidate)), realm_id, config_digest, revision, state_digest, state_text from play402_fixed_views_v1.view_states where realm_id = $1', [config.realmId]), error => error.code === '23505');
  } finally { await duplicateRealm.query('ROLLBACK'); duplicateRealm.release(); }
  assert.deepEqual(await savedRealm(config), baseline);
});

serial('PGV12 denied writes to new tables are checked without granting permissions or deleting data', async () => {
  const { config } = fixedPgFixture('main'), baseline = await savedRealm(config);
  for (const sql of [
    'delete from play402_fixed_views_v1.view_states where realm_id = $1 and false',
    'update play402_fixed_views_v1.migrations set digest = digest where false and $1::text is not null',
  ]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(client.query(sql, [config.realmId]), error => error.code === '42501');
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  assert.deepEqual(await savedRealm(config), baseline);
});

serial('PGV13 an actual row-lock timeout fails safely and recovers after the test transaction rolls back', async t => {
  const h = await fixture(t), handle = await ready(h), baseline = await savedRealm(h.config), client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('select realm_id from play402_fixed_views_v1.view_states where realm_id = $1 for update', [h.config.realmId]);
    expectFailure(await h.other.observe(h.grant.credential, handle), 'storage-failure');
  } finally { await client.query('ROLLBACK'); client.release(); }
  assert.deepEqual(await savedRealm(h.config), baseline);
  expectStatus(await h.other.read(h.grant.credential, handle, 0), 'page');
});

serial('PGV14 a closed test pool fails without changing a ready capture or retrying another pool', async t => {
  const h = await fixture(t), handle = await ready(h), baseline = await savedRealm(h.config);
  const closed = createLocalPool(appConfig); await closed.end();
  const unavailable = new FixedParticipationViewService(new PgFixedViewStore(closed, h.config), h.config);
  try { expectFailure(await unavailable.read(h.grant.credential, handle, 0), 'storage-failure'); }
  finally { unavailable.close(); }
  assert.deepEqual(await savedRealm(h.config), baseline);
  expectStatus(await h.other.read(h.grant.credential, handle, 1), 'page');
});

serial('PGV15 simulated acknowledgement loss after real COMMIT leaves an observable ready capture', async t => {
  const h = await fixture(t), handle = await reserve(h);
  let armed = false, syntheticFailures = 0, discarded = 0;
  const acknowledgementPool = { async connect() {
    const client = await pool.connect();
    return { async query(sql, parameters) {
      const result = await client.query(sql, parameters);
      if (sql === 'COMMIT' && armed) {
        armed = false; syntheticFailures++;
        // This is injected after a real successful COMMIT, not a real network disconnection.
        throw Error('Simulated commit acknowledgement loss.');
      }
      return result;
    }, release(discard) { if (discard) discarded++; client.release(discard); } };
  } };
  const wrapped = new PgFixedViewStore(acknowledgementPool, h.config);
  const port = { transact(binding, operation, work) {
    if (operation === 'publish') armed = true;
    return wrapped.transact(binding, operation, work);
  } };
  const delayed = new FixedParticipationViewService(port, h.config);
  try {
    expectFailure(await delayed.publish(h.grant.credential, handle, h.input.packet), 'outcome-unknown');
    assert.equal(syntheticFailures, 1); assert.equal(discarded, 1);
    expectStatus(await h.other.observe(h.grant.credential, handle), 'ready');
    expectStatus(await h.other.read(h.grant.credential, handle, 1), 'page');
  } finally { delayed.close(); }
});

serial('PGV16 the last revocation retains realm configuration and never reuses allocated identities', async t => {
  const h = await fixture(t), handle = await ready(h), before = await savedRealm(h.config);
  const previous = JSON.parse(before.state_text).sequence;
  expectStatus(await h.service.revoke(h.grant.credential), 'revoked');
  const saved = await savedRealm(h.config), state = JSON.parse(saved.state_text);
  assert.equal(saved.realm_slot, before.realm_slot); assert.equal(saved.config_digest, before.config_digest);
  assert.deepEqual(state.grants, []); assert.equal(state.sequence, previous);
  assert.ok(BigInt(saved.revision) > BigInt(before.revision));
  const changed = cloneHistory(h.config); changed.maxViewsPerGrant++;
  const incompatible = new FixedParticipationViewService(new PgFixedViewStore(otherPool, changed), changed);
  try { expectFailure(await incompatible.observe(h.grant.credential, handle), 'binding-mismatch'); }
  finally { incompatible.close(); }
  const replacement = h.own(await h.otherStore.issueTestGrant('alice'));
  assert.ok(BigInt(replacement.grantId) > BigInt(previous));
  expectFailure(await h.other.observe(replacement.credential, handle), 'stale');
});
