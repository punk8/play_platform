import assert from 'node:assert/strict';
import test from 'node:test';
import { PersistentLocalReadService } from '../src/server/local-read-adapter/service.ts';
import { accessHarness, paused } from './local-read-access-fixtures.mjs';
import { testCode } from './local-view-fixtures.mjs';

test('SA03 fresh instances share a grant and fixed pages without a live source', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const cookie = await h.login(), first = await h.service.handle(h.entries(), cookie);
  assert.equal(first.status, 200); assert.equal(first.body.data.page.total, 2);
  h.buy('new-entry', '1'); h.model.sync(); const before = h.store.rows.size;
  h.service.close();
  const other = h.make({ ...h.reader, entries: () => { throw Error('Source must not be used.'); } }); t.after(() => other.close());
  const next = await other.handle(h.entries({ cursor: first.body.data.page.nextCursor }), cookie);
  assert.equal(next.status, 200); assert.equal(next.body.data.items[0].firstTicket, '6');
  assert.deepEqual(next.body.data.snapshot, first.body.data.snapshot); assert.equal(next.body.data.page.total, 2);
  assert.equal(h.store.rows.size, before);
  const fresh = h.make(); t.after(() => fresh.close());
  assert.equal((await fresh.handle(h.entries({ queryId: 'refresh' }), cookie)).body.data.page.total, 3);
  assert.equal((await fresh.handle(h.entries({ cursor: first.body.data.page.cursor }), cookie)).status, 409);
});

test('SA03 configuration changes fail closed and stored grants contain no bearer token or access code', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const cookie = await h.login(), before = JSON.stringify([...h.store.rows]);
  assert.ok(!before.includes(cookie.split('=')[1])); assert.ok(!before.includes(testCode));
  for (const metadata of [{ ...h.metadata, pageSize: 2 }, { ...h.metadata, accounts: [h.metadata.accounts[0]] }]) {
    const other = new PersistentLocalReadService(h.store, h.reader, metadata, testCode, h.settings); t.after(() => other.close());
    assert.equal((await other.handle(h.body('session'), cookie)).status, 503);
  }
  const changedLimits = h.make(h.reader, { limits: { ...h.settings.limits, maxViews: 1 } }); t.after(() => changedLimits.close());
  assert.equal((await changedLimits.handle(h.body('session'), cookie)).status, 503);
  assert.equal(JSON.stringify([...h.store.rows]), before);
});

test('SA03 last grant capacity is atomic and disconnect releases only its shared grant', async t => {
  const h = await accessHarness({ limits: { maxSessions: 1 } }); t.after(h.shutdown);
  const other = h.make(); t.after(() => other.close());
  const results = await Promise.all([h.service, other].map(s => s.handle(h.body('connect', { accessCode: testCode }))));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 503]);
  const token = results.find(r => r.status === 200).cookie;
  const cookie = 'play402_local_read_access_session=' + token;
  assert.equal((await other.handle(h.body('disconnect'), cookie)).status, 200);
  assert.equal((await h.service.handle(h.body('session'), cookie)).status, 401);
  assert.equal((await h.service.handle(h.body('connect', { accessCode: testCode }))).status, 200);
});

test('SA03 cursor isolation, stale release and capacity preserve existing slots', async t => {
  const h = await accessHarness({ limits: { maxViews: 1 } }); t.after(h.shutdown);
  const cookie = await h.login(), first = await h.service.handle(h.entries(), cookie);
  const cursor = first.body.data.page.cursor;
  for (const patch of [{ accountId: 'bob' }, { viewId: 'other' }, { queryId: 'other' }, { cursor: 'tampered' }]) {
    assert.equal((await h.service.handle(h.entries({ cursor, ...patch }), cookie)).status, 409);
  }
  assert.equal((await h.service.handle(h.entries({ viewId: 'overflow' }), cookie)).body.error.code, 'CAPACITY');
  await h.service.handle(h.body('release', { accountId: 'alice', viewId: 'tab-one', queryId: 'stale' }), cookie);
  assert.equal((await h.service.handle(h.entries({ cursor }), cookie)).status, 200);
  await h.service.handle(h.body('release', { accountId: 'alice', viewId: 'tab-one', queryId: 'query-one' }), cookie);
  assert.equal((await h.service.handle(h.entries({ cursor }), cookie)).status, 409);
  assert.equal((await h.service.handle(h.entries({ viewId: 'replacement' }), cookie)).status, 200);
});

for (const action of ['disconnect', 'rotate', 'release', 'refresh']) {
  test(`SA03 pending capture cannot publish after cross-instance ${action}`, async t => {
    const h = await accessHarness(); t.after(h.shutdown);
    const entered = paused(), resume = paused(); t.after(() => resume.resolve());
    const slow = h.make({ ...h.reader, entries: (...args) => {
      const query = h.reader.entries(...args); let first = true;
      return { read: async (...input) => { const page = await query.read(...input); if (first) { first = false; entered.resolve(); await resume.promise; } return page; } };
    } }); t.after(() => slow.close());
    const cookie = await h.login(), pending = slow.handle(h.entries(), cookie); await entered.promise;
    if (action === 'disconnect') await h.service.handle(h.body('disconnect'), cookie);
    else if (action === 'rotate') await h.login(h.service, cookie);
    else if (action === 'release') await h.service.handle(h.body('release', { accountId: 'alice', viewId: 'tab-one', queryId: 'query-one' }), cookie);
    else assert.equal((await h.service.handle(h.entries(), cookie)).status, 200);
    resume.resolve(); const result = await pending;
    assert.equal(result.status, action === 'disconnect' || action === 'rotate' ? 401 : 409);
  });
}

for (const resource of ['round', 'transaction', 'leaderboard']) {
  test(`SA03 ${resource} rechecks shared authorization after asynchronous reads`, async t => {
    const h = await accessHarness(); t.after(h.shutdown);
    const entered = paused(), resume = paused(); t.after(() => resume.resolve());
    const slow = h.make({ ...h.reader, [resource]: async (...args) => {
      const result = await h.reader[resource](...args); entered.resolve(); await resume.promise; return result;
    } }); t.after(() => slow.close());
    const cookie = await h.login(), request = h.body(resource, { accountId: 'alice',
      ...(resource === 'transaction' ? { transactionId: h.ledger.read().transactions[0].ref.id } : {}) });
    const pending = slow.handle(request, cookie); await entered.promise;
    await h.service.handle(h.body('disconnect'), cookie); resume.resolve();
    assert.equal((await pending).status, 401);
  });
}

test('SA03 failed capture remains explicitly refreshable without expiry or automatic eviction', async t => {
  const h = await accessHarness({ limits: { maxPages: 1 } }); t.after(h.shutdown);
  const cookie = await h.login(), first = await h.service.handle(h.entries(), cookie);
  assert.equal(first.status, 503); assert.equal(first.body.error.code, 'CAPACITY');
  assert.equal((await h.service.handle(h.entries({ accountId: 'bob', queryId: 'bob' }), cookie)).status, 200);
});

test('SA03 storage errors and corrupt persisted state fail safely without source writes', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const cookie = await h.login(); await h.service.handle(h.entries(), cookie);
  const before = h.ledger.read(); h.store.failBefore = true;
  const failure = await h.service.handle(h.body('round', { accountId: 'alice' }), cookie);
  assert.deepEqual(failure.body.error, { code: 'QUERY_FAILED' });
  h.store.failBefore = false;
  [...h.store.rows.values()][0].state.grants[0].slots[0].pages[0].items[0].accountId = 'bob';
  assert.equal((await h.service.handle(h.body('session'), cookie)).status, 503);
  assert.deepEqual(h.ledger.read(), before);
});

test('SA03 unauthorized input cannot allocate state or invoke a source', async t => {
  const h = await accessHarness({ accounts: ['alice'] }); t.after(h.shutdown);
  assert.equal((await h.service.handle(h.body('connect', { accessCode: 'b'.repeat(64) }))).status, 401);
  assert.equal(h.store.rows.size, 0);
  const cookie = await h.login();
  for (const op of ['buy', 'sync', 'execute', 'reset']) assert.equal((await h.service.handle(h.body(op, { accountId: 'alice' }), cookie)).status, 400);
  assert.equal((await h.service.handle(h.body('round', { accountId: 'bob' }), cookie)).status, 403);
  assert.deepEqual(h.reads, []);
});
