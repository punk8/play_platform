import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { PersistentLocalReadService, readAccessCookieName } from '../src/server/local-read-adapter/service.ts';
import { createAccessBinding, decodeAccessState, encodeAccessState } from '../src/server/local-read-adapter/state.ts';
import { accessHarness, paused } from './local-read-access-fixtures.mjs';
import { testCode } from './local-view-fixtures.mjs';

test('SA03 access settings require explicit positive bounded capacities and a local realm', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  for (const settings of [{}, { ...h.settings, realmId: '' }, { ...h.settings, extra: true },
    ...[0, -1, 1.5, NaN, 10001].map(maxSessions => ({ ...h.settings, limits: { ...h.settings.limits, maxSessions } })),
    { ...h.settings, limits: { ...h.settings.limits, maxStateBytes: 16777217 } },
    { ...h.settings, limits: { maxSessions: 1 } }]) {
    assert.throws(() => createAccessBinding(h.metadata, testCode, settings));
  }
  assert.throws(() => createAccessBinding({ ...h.metadata, scope: { ...h.scope, mode: 'testnet' } }, testCode, h.settings));
});

test('SA03 persisted state round trips after JSONB object key reordering', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const cookie = await h.login(); await h.service.handle(h.entries(), cookie);
  const binding = createAccessBinding(h.metadata, testCode, h.settings), saved = [...h.store.rows.values()][0].state;
  function reorder(value) {
    if (Array.isArray(value)) return value.map(reorder);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).reverse().map(key => [key, reorder(value[key])]));
    return value;
  }
  assert.equal(encodeAccessState(decodeAccessState(reorder(saved), binding), binding), JSON.stringify(saved));
});

test('SA03 page chains reject semantically invalid persisted snapshots even with a recomputed checksum', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const cookie = await h.login(); await h.service.handle(h.entries(), cookie);
  const binding = createAccessBinding(h.metadata, testCode, h.settings), saved = [...h.store.rows.values()][0].state;
  for (const mutate of [
    pages => { pages[1].snapshot.snapshotId = 'other-snapshot'; },
    pages => { pages[1].page.cursor = pages[0].page.cursor; },
    pages => { pages[0].page.nextCursor = 'unrelated-cursor'; },
    pages => { pages[1].requestId = 'other-request'; },
    pages => { pages.pop(); },
    pages => { pages[1].items = structuredClone(pages[0].items); },
    pages => { for (const page of pages) page.query.sort = 'source-desc'; },
  ]) {
    const altered = structuredClone(saved); delete altered.checksum;
    mutate(altered.grants[0].slots[0].pages);
    const checksum = createHash('sha256').update(JSON.stringify([binding.key, binding.digest, altered])).digest('hex');
    assert.throws(() => decodeAccessState({ ...altered, checksum }, binding));
  }
});

test('SA03 persisted arrays reject accessors without executing them', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const binding = createAccessBinding(h.metadata, testCode, h.settings);
  let calls = 0; const grants = [];
  Object.defineProperty(grants, '0', { enumerable: true, get() { calls++; throw Error('Unsafe accessor.'); } });
  assert.throws(() => decodeAccessState({ schemaVersion: 1, grants, checksum: 'a'.repeat(64) }, binding));
  assert.equal(calls, 0);
});

test('SA03 explicit snapshot and realm byte quotas leave no partially published pages', async t => {
  for (const limits of [{ maxSnapshotBytes: 500 }, { maxStateBytes: 700 }]) {
    const h = await accessHarness({ limits }); t.after(h.shutdown);
    const cookie = await h.login(), before = h.ledger.read();
    const reply = await h.service.handle(h.entries(), cookie);
    assert.equal(reply.status, 503); assert.equal(reply.body.error.code, 'CAPACITY');
    assert.equal([...h.store.rows.values()][0].state.grants[0].slots[0].pages, null);
    assert.equal((await h.service.handle(h.body('session'), cookie)).status, 200);
    assert.deepEqual(h.ledger.read(), before);
  }
});

test('SA03 grants are isolated from legacy cookies, other realms and changed connection codes', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const cookie = await h.login();
  assert.equal((await h.service.handle(h.body('session'), cookie.replace(readAccessCookieName, 'play402_local_read_session'))).status, 401);
  assert.equal((await h.service.handle(h.body('session'), cookie + '; ' + cookie)).status, 401);
  const other = h.make(h.reader, { realmId: 'other-realm' }); t.after(() => other.close());
  assert.equal((await other.handle(h.body('session'), cookie)).status, 401);
  const changed = new PersistentLocalReadService(h.store, h.reader, h.metadata, 'b'.repeat(64), h.settings); t.after(() => changed.close());
  assert.equal((await changed.handle(h.body('session'), cookie)).status, 503);
});

test('SA03 an unknown connect outcome does not invent an expiry or evict a committed orphan grant', async t => {
  const h = await accessHarness({ limits: { maxSessions: 1 } }); t.after(h.shutdown);
  h.store.failAfter = true;
  const reply = await h.service.handle(h.body('connect', { accessCode: testCode }));
  assert.equal(reply.status, 503); assert.equal(reply.cookie, undefined);
  h.store.failAfter = false;
  assert.equal((await h.service.handle(h.body('connect', { accessCode: testCode }))).body.error.code, 'CAPACITY');
  assert.equal([...h.store.rows.values()][0].state.grants.length, 1);
});

test('SA03 closing a capturing instance cannot publish late pages and a fresh instance can explicitly refresh', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const entered = paused(), resume = paused(); t.after(() => resume.resolve());
  const slow = h.make({ ...h.reader, entries: (...args) => {
    const query = h.reader.entries(...args);
    return { read: async (...input) => { const page = await query.read(...input); entered.resolve(); await resume.promise; return page; } };
  } }); t.after(() => slow.close());
  const cookie = await h.login(), pending = slow.handle(h.entries(), cookie); await entered.promise;
  slow.close(); resume.resolve(); assert.equal((await pending).status, 401);
  assert.equal((await h.service.handle(h.entries(), cookie)).status, 200);
});

test('SA03 malformed source results are safe server failures, never client input errors', async t => {
  const h = await accessHarness(); t.after(h.shutdown);
  const cookie = await h.login();
  for (const resource of ['round', 'leaderboard', 'transaction']) {
    const service = h.make({ ...h.reader, [resource]: async () => ({ unexpected: true }) }); t.after(() => service.close());
    const reply = await service.handle(h.body(resource, { accountId: 'alice', ...(resource === 'transaction' ? { transactionId: 'tx-one' } : {}) }), cookie);
    assert.equal(reply.status, 503); assert.deepEqual(reply.body.error, { code: 'QUERY_FAILED' });
  }
});
