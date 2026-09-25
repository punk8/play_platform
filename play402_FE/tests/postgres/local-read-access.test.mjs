import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgReadAccessStore } from '../../src/server/local-read-adapter/pg-store.ts';
import { migrateReadAccessDatabase } from '../../src/server/local-read-adapter/migrate.ts';
import { createAccessBinding } from '../../src/server/local-read-adapter/state.ts';
import { PersistentLocalReadService, readAccessCookieName } from '../../src/server/local-read-adapter/service.ts';
import { viewHarness, testCode } from '../local-view-fixtures.mjs';
import { accessLimits, paused } from '../local-read-access-fixtures.mjs';

let pool, otherPool, owner, baseline;
async function legacyDigest() {
  const result = await pool.query('select to_jsonb(s)::text as value from play402_local_v1.snapshots s order by to_jsonb(s)::text');
  return { rows: result.rows.length, digest: createHash('sha256').update(JSON.stringify(result.rows)).digest('hex') };
}
before(async () => {
  const config = await readLocalConfig(); pool = createLocalPool(config); otherPool = createLocalPool(config);
  owner = createLocalPool(await readLocalConfig('owner'), 'owner'); baseline = await legacyDigest();
});
after(async () => {
  try { if (baseline) assert.deepEqual(await legacyDigest(), baseline, 'Existing scenario rows must remain byte-for-byte unchanged.'); }
  finally { await Promise.all([pool?.end(), otherPool?.end(), owner?.end()]); }
});
async function fixture(t, limits = {}) {
  const h = await viewHarness(); t.after(() => h.service.close());
  const metadata = { ...h.metadata, pageSize: 1 };
  const settings = { realmId: 'sa03-' + randomUUID(), limits: { ...accessLimits, ...limits } };
  const make = (target = pool, reader = h.reader) => {
    const service = new PersistentLocalReadService(new PgReadAccessStore(target), reader, metadata, testCode, settings);
    t.after(() => service.close()); return service;
  };
  const service = make();
  const login = async (target = service) => {
    const result = await target.handle(h.body('connect', { accessCode: testCode }));
    assert.equal(result.status, 200); return readAccessCookieName + '=' + result.cookie;
  };
  return { ...h, metadata, settings, service, make, login, binding: createAccessBinding(metadata, testCode, settings) };
}
function inFreshProcess(data) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./read-access-process.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', invalid = false;
    const timer = setTimeout(() => { invalid = true; child.kill(); }, 15000);
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 131072) { invalid = true; child.kill(); } });
    child.stderr.resume();
    child.on('error', () => { clearTimeout(timer); reject(Error('Child process could not start.')); });
    child.on('exit', code => {
      clearTimeout(timer);
      if (invalid || code !== 0) return reject(Error('Child process test failed.'));
      try { resolve(JSON.parse(output)); } catch { reject(Error('Invalid child test output.')); }
    });
    child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify(data));
  });
}

test('SA03 PostgreSQL migration rerun is unchanged and privileges remain limited to the isolated schema', async () => {
  assert.deepEqual(await migrateReadAccessDatabase(owner), { version: 1, applied: false });
  const result = await pool.query("select has_table_privilege(current_user, 'play402_read_access_v1.access_states', 'SELECT,INSERT,UPDATE') as access, has_table_privilege(current_user, 'play402_read_access_v1.access_states', 'DELETE') as deletion, has_schema_privilege(current_user, 'play402_read_access_v1', 'CREATE') as creation");
  assert.deepEqual(result.rows, [{ access: true, deletion: false, creation: false }]);
  const publicAccess = await owner.query("select a.privilege_type from pg_namespace n cross join lateral aclexplode(n.nspacl) a where n.nspname = 'play402_read_access_v1' and a.grantee = 0");
  assert.equal(publicAccess.rowCount, 0);
  assert.deepEqual(await legacyDigest(), baseline);
});

test('SA03 PostgreSQL fixed pages and grants recover in a separate process without the original source', async t => {
  const h = await fixture(t), cookie = await h.login();
  const first = await h.service.handle(h.entries(), cookie); assert.equal(first.status, 200);
  h.service.close(); h.buy('later', '1'); h.model.sync();
  const child = await inFreshProcess({ metadata: h.metadata, code: testCode, settings: h.settings, cookie,
    request: h.entries({ cursor: first.body.data.page.nextCursor }) });
  assert.equal(child.status, 200); assert.deepEqual(child.body.data.snapshot, first.body.data.snapshot);
  assert.equal(child.body.data.page.total, 2); assert.equal(child.body.data.items[0].firstTicket, '6');
  const other = h.make(otherPool);
  assert.equal((await other.handle(h.body('disconnect'), cookie)).status, 200);
  const revoked = await inFreshProcess({ metadata: h.metadata, code: testCode, settings: h.settings, cookie,
    request: h.entries({ cursor: first.body.data.page.cursor }) });
  assert.equal(revoked.status, 401);
});

test('SA03 PostgreSQL last grant capacity is serialized across pools and readonly requests do not rewrite state', async t => {
  const h = await fixture(t, { maxSessions: 1 }), other = h.make(otherPool);
  const replies = await Promise.all([h.service, other].map(s => s.handle(h.body('connect', { accessCode: testCode }))));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 503]);
  const cookie = readAccessCookieName + '=' + replies.find(r => r.status === 200).cookie;
  const saved = await pool.query('select revision, state::text as state from play402_read_access_v1.access_states where realm_key=$1', [h.binding.key]);
  assert.ok(!saved.rows[0].state.includes(cookie.split('=')[1])); assert.ok(!saved.rows[0].state.includes(testCode));
  assert.equal((await other.handle(h.body('session'), cookie)).status, 200);
  assert.equal((await h.service.handle(h.body('round', { accountId: 'alice' }), cookie)).status, 200);
  assert.deepEqual((await pool.query('select revision, state::text as state from play402_read_access_v1.access_states where realm_key=$1', [h.binding.key])).rows, saved.rows);
});

test('SA03 PostgreSQL refresh and revocation invalidate delayed capture across independent pools', async t => {
  for (const action of ['refresh', 'disconnect']) {
    const h = await fixture(t), entered = paused(), resume = paused(); t.after(() => resume.resolve());
    const slow = h.make(otherPool, { ...h.reader, entries: (...args) => {
      const query = h.reader.entries(...args); let first = true;
      return { read: async (...input) => { const page = await query.read(...input); if (first) { first = false; entered.resolve(); await resume.promise; } return page; } };
    } });
    const cookie = await h.login(), pending = slow.handle(h.entries(), cookie); await entered.promise;
    const update = await h.service.handle(action === 'refresh' ? h.entries() : h.body('disconnect'), cookie);
    assert.equal(update.status, 200); resume.resolve();
    assert.equal((await pending).status, action === 'refresh' ? 409 : 401);
  }
});

test('SA03 PostgreSQL damaged state fails closed and explicit fixture restoration recovers without source writes', async t => {
  const h = await fixture(t), cookie = await h.login(); await h.service.handle(h.entries(), cookie);
  const saved = (await pool.query('select state from play402_read_access_v1.access_states where realm_key=$1', [h.binding.key])).rows[0].state;
  const altered = structuredClone(saved); altered.grants[0].slots[0].pages[0].items[0].accountId = 'bob';
  await pool.query('update play402_read_access_v1.access_states set state=$2::jsonb where realm_key=$1', [h.binding.key, JSON.stringify(altered)]);
  try {
    const reply = await h.make(otherPool).handle(h.body('session'), cookie);
    assert.equal(reply.status, 503); assert.deepEqual(reply.body.error, { code: 'QUERY_FAILED' });
  } finally {
    // Restore only this test's new realm, not any historical scenario or another grant.
    await pool.query('update play402_read_access_v1.access_states set state=$2::jsonb where realm_key=$1', [h.binding.key, JSON.stringify(saved)]);
  }
  assert.equal((await h.service.handle(h.body('session'), cookie)).status, 200);
  assert.deepEqual(await legacyDigest(), baseline);
});

test('SA03 PostgreSQL isolated lock timeout and closed pool are safe and recover without automatic retries', async t => {
  const h = await fixture(t), cookie = await h.login(), client = await pool.connect();
  const lock = createHash('sha256').update('play402-read-access-v1:' + h.binding.key).digest().readBigInt64BE().toString();
  try {
    await client.query('BEGIN'); await client.query('select pg_advisory_xact_lock($1::bigint)', [lock]);
    assert.equal((await h.make(otherPool).handle(h.body('session'), cookie)).status, 503);
  } finally { await client.query('ROLLBACK'); client.release(); }
  assert.equal((await h.make(otherPool).handle(h.body('session'), cookie)).status, 200);
  const closed = createLocalPool(await readLocalConfig()); await closed.end();
  const result = await h.make(closed).handle(h.body('session'), cookie);
  assert.equal(result.status, 503); assert.deepEqual(result.body.error, { code: 'QUERY_FAILED' });
  assert.equal((await h.service.handle(h.body('session'), cookie)).status, 200);
});
