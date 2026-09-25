import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryFixedViewStore, FixedParticipationViewService, createFixedViewBinding } from '../src/server/fixed-participation-view/index.ts';
import { historyFixture, cloneHistory } from './index-participation-pages-fixtures.mjs';
import { participationHarness } from './participation-fixtures.mjs';

const kind = 'simulated-fixed-participation-view';
const failedStatuses = new Set(['invalid', 'capacity', 'binding-mismatch', 'history-rejected',
  'unauthorized', 'stale', 'conflict', 'closed', 'storage-failure', 'outcome-unknown']);

function configFor(input = historyFixture(), changes = {}) {
  return cloneHistory({ realmId: 'fixed-view-realm', queries: [{ queryId: 'query-one',
    query: input.expected.query, source: input.expected.source }], limits: input.limits,
  maxEncodedBytes: 131072, maxGrants: 8, maxViewsPerGrant: 8, maxStateBytes: 1048576, ...changes });
}

function frozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) frozen(child);
}

function reply(result, status) {
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.executionKind, kind);
  assert.equal(result.status, status);
  frozen(result);
  return result;
}

function failure(result, status, attemptedHandle = false) {
  assert.ok(failedStatuses.has(result.status), result.status);
  if (status) assert.equal(result.status, status);
  reply(result, result.status);
  assert.equal(typeof result.reason, 'string');
  assert.match(result.reason, /^[a-z][a-z-]*$/);
  assert.deepEqual(Object.keys(result).sort(),
    ['schemaVersion', 'executionKind', 'status', 'reason', ...(attemptedHandle ? ['handle'] : [])].sort());
  assert.doesNotMatch(JSON.stringify(result), /private|sensitive|source-row-|provider\.example/);
  return result;
}

async function setup(options = {}, changes = {}) {
  const input = historyFixture(options), config = configFor(input, changes);
  const store = new MemoryFixedViewStore(config), service = new FixedParticipationViewService(store, config);
  const grant = reply(await store.issueTestGrant('alice'), 'granted');
  assert.equal(grant.accountId, 'alice');
  assert.equal(typeof grant.credential, 'string');
  assert.ok(grant.credential.length > 0);
  assert.match(grant.grantId, /^[1-9][0-9]*$/);
  return { input, config, store, service, grant };
}

async function reserve(h, viewId = 'view-one', input = h.input, service = h.service, credential = h.grant.credential) {
  return reply(await service.reserve(credential, { viewId, queryId: 'query-one' }, input.expected), 'pending').handle;
}

async function ready(h, viewId = 'view-one') {
  const handle = await reserve(h, viewId);
  reply(await h.service.publish(h.grant.credential, handle, h.input.packet), 'ready');
  return handle;
}

function pauseStore(store) {
  let gate;
  return {
    pause(operation) {
      assert.equal(gate, undefined);
      let entered, resume;
      const arrived = new Promise(resolve => { entered = resolve; });
      const released = new Promise(resolve => { resume = resolve; });
      gate = { operation, entered, released };
      return { arrived, release: resume };
    },
    async transact(binding, operation, work) {
      if (gate?.operation === operation) {
        const current = gate; gate = undefined;
        current.entered(); await current.released;
      }
      return store.transact(binding, operation, work);
    },
  };
}

test('FV01 reserve publish and successive reads preserve independently expected rows', async () => {
  const h = await setup(), handle = await reserve(h);
  assert.deepEqual(Object.keys(handle).sort(), ['realmId', 'grantId', 'accountId', 'viewId', 'queryId', 'generation'].sort());
  assert.equal(handle.realmId, 'fixed-view-realm');
  assert.equal(handle.grantId, h.grant.grantId);
  assert.equal(handle.accountId, 'alice');
  assert.equal(handle.viewId, 'view-one');
  assert.equal(handle.queryId, 'query-one');
  assert.ok(Number.isSafeInteger(handle.generation) && handle.generation > 0);
  const before = cloneHistory(h.input);
  reply(await h.service.observe(h.grant.credential, handle), 'pending');
  const pending = reply(await h.service.read(h.grant.credential, handle, 0), 'pending');
  assert.deepEqual(pending.handle, handle); assert.equal('page' in pending, false);
  reply(await h.service.publish(h.grant.credential, handle, h.input.packet), 'ready');
  for (const [pageIndex, ids] of [[0, ['source-row-one']], [1, ['source-row-two']]]) {
    const result = reply(await h.service.read(h.grant.credential, handle, pageIndex), 'page');
    assert.equal(result.pageIndex, pageIndex);
    assert.deepEqual(result.handle, handle);
    assert.deepEqual(result.page.items.map(row => row.sourceRecordId), ids);
    assert.equal(result.completion, 'supplied-chain-checked');
    assert.equal(result.sourceCoverage, 'unverified');
  }
  const observed = reply(await h.service.observe(h.grant.credential, handle), 'ready');
  assert.equal('page' in observed, false); assert.equal('encoded' in observed, false);
  assert.deepEqual(h.input, before);
});

test('FV02 a legitimate empty fixed view publishes one terminal empty page', async () => {
  const h = await setup({ rows: [] }), handle = await ready(h);
  const result = reply(await h.service.read(h.grant.credential, handle, 0), 'page');
  assert.deepEqual(result.page.items, []);
  assert.equal(result.page.page.total, 0);
  assert.equal(result.page.page.nextCursor, null);
  failure(await h.service.read(h.grant.credential, handle, 1));
});

test('FV03 a new service observes pending and reads ready pages from the same memory store', async () => {
  const h = await setup(), handle = await reserve(h);
  const other = new FixedParticipationViewService(h.store, cloneHistory(h.config));
  reply(await other.observe(h.grant.credential, handle), 'pending');
  reply(await other.publish(h.grant.credential, handle, h.input.packet), 'ready');
  assert.deepEqual((await h.service.read(h.grant.credential, handle, 1)).page.items.map(row => row.sourceRecordId), ['source-row-two']);
});

test('FV04 closing one service neither revokes a shared grant nor removes its views', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  h.service.close();
  for (const call of [
    () => h.service.reserve(h.grant.credential, { viewId: 'other', queryId: 'query-one' }, h.input.expected),
    () => h.service.refresh(h.grant.credential, handle, h.input.expected),
    () => h.service.publish(h.grant.credential, handle, h.input.packet),
    () => h.service.observe(h.grant.credential, handle),
    () => h.service.read(h.grant.credential, handle, 0),
    () => h.service.release(h.grant.credential, handle),
    () => h.service.revoke(h.grant.credential),
  ]) failure(await call(), 'closed');
  assert.deepEqual(h.store.snapshot(), before);
  const other = new FixedParticipationViewService(h.store, h.config);
  reply(await other.read(h.grant.credential, handle, 0), 'page');
});

test('FV05 reserve never implicitly replaces an occupied view ID', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  failure(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'query-one' }, h.input.expected), 'conflict');
  assert.deepEqual(h.store.snapshot(), before);
  reply(await h.service.read(h.grant.credential, handle, 1), 'page');
});

test('FV06 refresh makes the old generation stale and keeps other ready views intact', async () => {
  const h = await setup(), old = await ready(h), unrelated = await ready(h, 'unrelated');
  const next = reply(await h.service.refresh(h.grant.credential, old, h.input.expected), 'pending').handle;
  assert.ok(next.generation > old.generation);
  failure(await h.service.read(h.grant.credential, old, 0), 'stale');
  failure(await h.service.release(h.grant.credential, old), 'stale');
  const bad = cloneHistory(h.input.packet); bad.pages.pop();
  failure(await h.service.publish(h.grant.credential, next, bad), 'history-rejected');
  reply(await h.service.observe(h.grant.credential, next), 'pending');
  assert.notEqual((await h.service.read(h.grant.credential, next, 0)).status, 'page');
  reply(await h.service.read(h.grant.credential, unrelated, 1), 'page');
});

test('FV07 release then same-name reserve cannot revive the old handle', async () => {
  const h = await setup(), old = await ready(h);
  reply(await h.service.release(h.grant.credential, old), 'released');
  failure(await h.service.release(h.grant.credential, old), 'stale');
  const next = await reserve(h);
  assert.ok(next.generation > old.generation);
  for (const call of [
    () => h.service.observe(h.grant.credential, old),
    () => h.service.read(h.grant.credential, old, 0),
    () => h.service.publish(h.grant.credential, old, h.input.packet),
    () => h.service.refresh(h.grant.credential, old, h.input.expected),
    () => h.service.release(h.grant.credential, old),
  ]) failure(await call(), 'stale');
  reply(await h.service.observe(h.grant.credential, next), 'pending');
});

test('FV08 revocation removes only that grant and does not reuse its identity', async () => {
  const h = await setup(), old = await ready(h);
  const another = reply(await h.store.issueTestGrant('alice'), 'granted');
  const preserved = await reserve(h, 'other-grant', h.input, h.service, another.credential);
  reply(await h.service.revoke(h.grant.credential), 'revoked');
  failure(await h.service.observe(h.grant.credential, old), 'unauthorized');
  const replacement = reply(await h.store.issueTestGrant('alice'), 'granted');
  assert.notEqual(replacement.credential, h.grant.credential);
  assert.ok(BigInt(replacement.grantId) > BigInt(h.grant.grantId));
  failure(await h.service.observe(replacement.credential, old), 'stale');
  reply(await h.service.observe(another.credential, preserved), 'pending');
});

test('FV09 every complete handle field is checked without deleting the valid slot', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  const changes = { realmId: 'other-realm', grantId: '9999', accountId: 'bob', viewId: 'other-view', queryId: 'other-query', generation: handle.generation + 1 };
  for (const [field, value] of Object.entries(changes)) {
    const wrong = { ...handle, [field]: value };
    for (const call of [
      () => h.service.observe(h.grant.credential, wrong),
      () => h.service.read(h.grant.credential, wrong, 0),
      () => h.service.publish(h.grant.credential, wrong, h.input.packet),
      () => h.service.refresh(h.grant.credential, wrong, h.input.expected),
      () => h.service.release(h.grant.credential, wrong),
    ]) failure(await call());
  }
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV10 wrong credentials never return a page or change reserved state', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  for (const credential of [undefined, null, '', 'wrong-credential', {}, h.grant.credential + 'x']) {
    failure(await h.service.read(credential, handle, 0));
    failure(await h.service.publish(credential, handle, h.input.packet));
    failure(await h.service.revoke(credential));
  }
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV11 configured account isolation applies before source history is published', async () => {
  const input = historyFixture(), bob = historyFixture();
  bob.expected.query.viewer.accountId = 'bob';
  const config = configFor(input);
  config.queries.push({ queryId: 'bob-query', query: bob.expected.query, source: bob.expected.source });
  const store = new MemoryFixedViewStore(config), service = new FixedParticipationViewService(store, config);
  const alice = await store.issueTestGrant('alice'), grant = await store.issueTestGrant('bob');
  const handle = reply(await service.reserve(alice.credential, { viewId: 'alice-view', queryId: 'query-one' }, input.expected), 'pending').handle;
  failure(await service.reserve(grant.credential, { viewId: 'wrong-account', queryId: 'query-one' }, input.expected));
  failure(await service.observe(grant.credential, handle));
  reply(await service.reserve(grant.credential, { viewId: 'bob-view', queryId: 'bob-query' }, bob.expected), 'pending');
  failure(await store.issueTestGrant('unconfigured-account'));
});

test('FV12 query and source profiles match the complete independently supplied expected input', async () => {
  const h = await setup(), before = cloneHistory(h.store.snapshot());
  for (const mutate of [
    expected => { for (const scope of [expected.query.scope, expected.query.viewer.scope,
      expected.query.round.scope, expected.query.asset.scope]) scope.scenarioId = 'other'; },
    expected => { expected.query.viewer.accountId = 'bob'; },
    expected => { expected.query.round.ruleVersion = 'other'; },
    expected => { expected.query.round.roundId = 'other'; },
    expected => { expected.query.asset.symbol = 'OTHER'; },
    expected => { expected.query.asset.decimals = 18; },
    expected => { expected.query.asset.assetId = 'other'; },
    expected => { expected.query.pageSize = 2; },
    expected => { expected.source.sourceId = 'other'; },
    expected => { expected.source.deploymentId = 'other'; },
    expected => { expected.source.modelVersion = 'other'; },
    expected => { expected.source.queryKey = 'other'; },
  ]) {
    const expected = cloneHistory(h.input.expected); mutate(expected);
    failure(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'query-one' }, expected), 'binding-mismatch');
  }
  failure(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'missing-query' }, h.input.expected));
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV13 remaining expected semantics are checked during publish without silently repairing pending', async () => {
  const h = await setup(), malformed = cloneHistory(h.input);
  malformed.expected.requests[1].offset = 0;
  const handle = await reserve(h, 'view-one', malformed);
  failure(await h.service.publish(h.grant.credential, handle, h.input.packet), 'history-rejected');
  reply(await h.service.observe(h.grant.credential, handle), 'pending');
  const repaired = reply(await h.service.refresh(h.grant.credential, handle, h.input.expected), 'pending').handle;
  reply(await h.service.publish(h.grant.credential, repaired, h.input.packet), 'ready');
});

test('FV14 publish cannot replace the trusted expectation using packet-side metadata', async () => {
  const h = await setup(), handle = await reserve(h), packet = cloneHistory(h.input.packet);
  for (const page of packet.pages) { page.query.viewer.accountId = 'bob'; for (const row of page.items) row.accountId = 'bob'; }
  failure(await h.service.publish(h.grant.credential, handle, packet), 'history-rejected');
  assert.deepEqual(h.store.snapshot().grants[0].views[0].expected, h.input.expected);
  assert.equal(h.store.snapshot().grants[0].views[0].encoded, null);
});

test('FV15 ready publication is idempotent only for the same canonical raw capture', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  reply(await h.service.publish(h.grant.credential, handle, cloneHistory(h.input.packet)), 'ready');
  assert.deepEqual(h.store.snapshot(), before);
  const different = cloneHistory(h.input.packet);
  different.pages[0].items[0].transactionId = 'different-valid-transaction';
  failure(await h.service.publish(h.grant.credential, handle, different), 'conflict');
  assert.deepEqual(h.store.snapshot(), before);
  assert.equal((await h.service.read(h.grant.credential, handle, 0)).page.items[0].transactionId, 'mock-buy-one');
});

test('FV16 invalid page indices are rejected without coercion or fallback to page zero', async () => {
  const h = await setup(), handle = await ready(h);
  for (const pageIndex of [undefined, null, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', true, {}, 2, 100]) {
    failure(await h.service.read(h.grant.credential, handle, pageIndex));
  }
});

test('FV17 a refresh during paused publication prevents the late generation from becoming ready', async () => {
  const h = await setup(), handle = await reserve(h), wrapper = pauseStore(h.store);
  const delayed = new FixedParticipationViewService(wrapper, h.config), gate = wrapper.pause('publish');
  const pending = delayed.publish(h.grant.credential, handle, h.input.packet);
  await gate.arrived;
  const next = reply(await h.service.refresh(h.grant.credential, handle, h.input.expected), 'pending').handle;
  gate.release(); failure(await pending, 'stale');
  reply(await h.service.observe(h.grant.credential, next), 'pending');
});

test('FV18 a revoked grant cannot publish after the initial permission check', async () => {
  const h = await setup(), handle = await reserve(h), wrapper = pauseStore(h.store);
  const delayed = new FixedParticipationViewService(wrapper, h.config), gate = wrapper.pause('publish');
  const pending = delayed.publish(h.grant.credential, handle, h.input.packet);
  await gate.arrived; reply(await h.service.revoke(h.grant.credential), 'revoked');
  gate.release(); failure(await pending, 'unauthorized');
  assert.deepEqual(h.store.snapshot().grants, []);
});

test('FV19 release and same-name recreation reject a late old publication', async () => {
  const h = await setup(), handle = await reserve(h), wrapper = pauseStore(h.store);
  const delayed = new FixedParticipationViewService(wrapper, h.config), gate = wrapper.pause('publish');
  const pending = delayed.publish(h.grant.credential, handle, h.input.packet);
  await gate.arrived; reply(await h.service.release(h.grant.credential, handle), 'released');
  const next = await reserve(h); gate.release(); failure(await pending, 'stale');
  reply(await h.service.observe(h.grant.credential, next), 'pending');
});

test('FV20 read-final rechecks a refresh instead of returning a previously copied page', async () => {
  const h = await setup(), handle = await ready(h), wrapper = pauseStore(h.store);
  const delayed = new FixedParticipationViewService(wrapper, h.config), gate = wrapper.pause('read-final');
  const pending = delayed.read(h.grant.credential, handle, 0);
  await gate.arrived; await h.service.refresh(h.grant.credential, handle, h.input.expected);
  gate.release(); failure(await pending, 'stale');
});

test('FV21 read-final rechecks revocation and never exposes the already restored page', async () => {
  const h = await setup(), handle = await ready(h), wrapper = pauseStore(h.store);
  const delayed = new FixedParticipationViewService(wrapper, h.config), gate = wrapper.pause('read-final');
  const pending = delayed.read(h.grant.credential, handle, 1);
  await gate.arrived; await h.service.revoke(h.grant.credential);
  gate.release(); failure(await pending, 'unauthorized');
});

test('FV22 read-final rechecks release and instance close', async () => {
  for (const change of ['release', 'close']) {
    const h = await setup(), handle = await ready(h), wrapper = pauseStore(h.store);
    const delayed = new FixedParticipationViewService(wrapper, h.config), gate = wrapper.pause('read-final');
    const pending = delayed.read(h.grant.credential, handle, 0);
    await gate.arrived;
    if (change === 'release') await h.service.release(h.grant.credential, handle); else delayed.close();
    gate.release(); failure(await pending, change === 'release' ? 'stale' : 'closed');
  }
});

test('FV23 reserve failure before commit has no attempted handle and does not consume sequence', async () => {
  const h = await setup(), before = cloneHistory(h.store.snapshot());
  h.store.failNext('reserve', 'before-commit');
  failure(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'query-one' }, h.input.expected), 'storage-failure');
  assert.deepEqual(h.store.snapshot(), before);
  const handle = await reserve(h); assert.equal(handle.generation, before.sequence + 1);
});

test('FV24 reserve unknown commit returns its attempted handle for exact generation observation', async () => {
  const h = await setup(); h.store.failNext('reserve', 'after-commit');
  const result = failure(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'query-one' }, h.input.expected), 'outcome-unknown', true);
  const other = new FixedParticipationViewService(h.store, h.config);
  reply(await other.observe(h.grant.credential, result.handle), 'pending');
  assert.equal(h.store.snapshot().grants[0].views.length, 1);
});

test('FV25 refresh before-commit preserves the old ready view and after-commit exposes the new pending handle', async () => {
  const h = await setup(), old = await ready(h), before = cloneHistory(h.store.snapshot());
  h.store.failNext('refresh', 'before-commit');
  failure(await h.service.refresh(h.grant.credential, old, h.input.expected), 'storage-failure');
  assert.deepEqual(h.store.snapshot(), before);
  reply(await h.service.read(h.grant.credential, old, 0), 'page');
  h.store.failNext('refresh', 'after-commit');
  const result = failure(await h.service.refresh(h.grant.credential, old, h.input.expected), 'outcome-unknown', true);
  assert.ok(result.handle.generation > old.generation);
  failure(await h.service.observe(h.grant.credential, old), 'stale');
  reply(await h.service.observe(h.grant.credential, result.handle), 'pending');
});

test('FV26 publication before-commit leaves pending while unknown commit is observable ready', async () => {
  const h = await setup(), handle = await reserve(h), before = cloneHistory(h.store.snapshot());
  h.store.failNext('publish', 'before-commit');
  failure(await h.service.publish(h.grant.credential, handle, h.input.packet), 'storage-failure');
  assert.deepEqual(h.store.snapshot(), before);
  h.store.failNext('publish', 'after-commit');
  failure(await h.service.publish(h.grant.credential, handle, h.input.packet), 'outcome-unknown');
  reply(await h.service.observe(h.grant.credential, handle), 'ready');
  reply(await h.service.read(h.grant.credential, handle, 0), 'page');
});

test('FV27 release failure preserves ready and unknown commit makes only that handle stale', async () => {
  const h = await setup(), handle = await ready(h), other = await ready(h, 'other'), before = cloneHistory(h.store.snapshot());
  h.store.failNext('release', 'before-commit');
  failure(await h.service.release(h.grant.credential, handle), 'storage-failure');
  assert.deepEqual(h.store.snapshot(), before);
  h.store.failNext('release', 'after-commit');
  failure(await h.service.release(h.grant.credential, handle), 'outcome-unknown');
  failure(await h.service.observe(h.grant.credential, handle), 'stale');
  reply(await h.service.read(h.grant.credential, other, 0), 'page');
});

test('FV28 revoke unknown commit leaves authorization absent without pretending to prove operation history', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  h.store.failNext('revoke', 'before-commit');
  failure(await h.service.revoke(h.grant.credential), 'storage-failure');
  assert.deepEqual(h.store.snapshot(), before);
  h.store.failNext('revoke', 'after-commit');
  failure(await h.service.revoke(h.grant.credential), 'outcome-unknown');
  failure(await h.service.observe(h.grant.credential, handle), 'unauthorized');
  assert.deepEqual(h.store.snapshot().grants, []);
});

test('FV29 read-only and identical ready replay failures do not fabricate unknown writes', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  for (const operation of ['observe', 'read-check', 'read-final', 'publish-check']) {
    h.store.failNext(operation, 'after-commit');
    const result = operation === 'observe' ? await h.service.observe(h.grant.credential, handle)
      : operation.startsWith('read') ? await h.service.read(h.grant.credential, handle, 0)
        : await h.service.publish(h.grant.credential, handle, h.input.packet);
    failure(result, 'storage-failure');
    assert.deepEqual(h.store.snapshot(), before);
  }
  h.store.failNext('publish', 'after-commit');
  failure(await h.service.publish(h.grant.credential, handle, h.input.packet), 'storage-failure');
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV30 a targeted fault is neither consumed by another operation nor retried automatically', async () => {
  const h = await setup(), handle = await ready(h);
  h.store.failNext('release', 'before-commit');
  reply(await h.service.observe(h.grant.credential, handle), 'ready');
  reply(await h.service.read(h.grant.credential, handle, 0), 'page');
  failure(await h.service.release(h.grant.credential, handle), 'storage-failure');
  reply(await h.service.observe(h.grant.credential, handle), 'ready');
  reply(await h.service.release(h.grant.credential, handle), 'released');
});

test('FV31 concurrent last-view reservation has one winner and never evicts the winning slot', async () => {
  const h = await setup({}, { maxViewsPerGrant: 1 });
  const other = new FixedParticipationViewService(h.store, h.config);
  const results = await Promise.all([
    h.service.reserve(h.grant.credential, { viewId: 'first', queryId: 'query-one' }, h.input.expected),
    other.reserve(h.grant.credential, { viewId: 'second', queryId: 'query-one' }, h.input.expected),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), ['capacity', 'pending']);
  const winner = results.find(result => result.status === 'pending');
  reply(await h.service.publish(h.grant.credential, winner.handle, h.input.packet), 'ready');
  assert.equal(h.store.snapshot().grants[0].views.length, 1);
});

test('FV32 grant capacity is explicit and revocation frees capacity without credential reuse', async () => {
  const h = await setup({}, { maxGrants: 1 }), before = cloneHistory(h.store.snapshot());
  failure(await h.store.issueTestGrant('alice'), 'capacity');
  assert.deepEqual(h.store.snapshot(), before);
  await h.service.revoke(h.grant.credential);
  const replacement = reply(await h.store.issueTestGrant('alice'), 'granted');
  assert.notEqual(replacement.grantId, h.grant.grantId);
  assert.notEqual(replacement.credential, h.grant.credential);
});

test('FV33 total state byte limits include metadata expected and JSON-escaped encoded capture', async () => {
  const baseline = await setup(); await ready(baseline);
  const state = baseline.store.snapshot(), exact = Buffer.byteLength(JSON.stringify(state));
  const view = state.grants[0].views[0];
  assert.ok(exact > Buffer.byteLength(view.encoded));
  assert.ok(exact > Buffer.byteLength(JSON.stringify(view.expected)) + Buffer.byteLength(view.encoded));
  const exactRun = await setup({}, { maxStateBytes: exact }); await ready(exactRun);
  assert.equal(Buffer.byteLength(JSON.stringify(exactRun.store.snapshot())), exact);
  const small = await setup({}, { maxStateBytes: exact - 1 }), handle = await reserve(small);
  const before = cloneHistory(small.store.snapshot());
  failure(await small.service.publish(small.grant.credential, handle, small.input.packet), 'capacity');
  assert.deepEqual(small.store.snapshot(), before);
});

test('FV34 invalid configuration rejects safely and no capacity or mode has an implicit default', () => {
  const original = configFor();
  const candidates = [undefined, null, {}, [], { ...original, extra: 'private' }];
  for (const field of Object.keys(original)) { const omitted = cloneHistory(original); delete omitted[field]; candidates.push(omitted); }
  for (const field of ['maxEncodedBytes', 'maxGrants', 'maxViewsPerGrant', 'maxStateBytes']) {
    for (const value of [0, -1, 0.5, '1', null, Infinity, Number.MAX_SAFE_INTEGER + 1]) candidates.push({ ...original, [field]: value });
  }
  candidates.push({ ...original, queries: [] }, { ...original, queries: [original.queries[0], original.queries[0]] });
  for (const [field, value] of Object.entries({ maxEncodedBytes: 131073, maxGrants: 10001, maxViewsPerGrant: 10001, maxStateBytes: 16777217 })) {
    candidates.push({ ...original, [field]: value });
  }
  for (const field of Object.keys(original.limits)) {
    const limits = { ...original.limits }; delete limits[field]; candidates.push({ ...original, limits });
  }
  for (const value of candidates) for (const make of [createFixedViewBinding, config => new MemoryFixedViewStore(config)]) {
    assert.throws(() => make(value), error => {
      assert.ok(error instanceof Error); assert.doesNotMatch(error.message, /private|sensitive|provider\.example/); return true;
    });
  }
});

test('FV35 binding copies the full configuration and rejects mismatch even after all grants are revoked', async () => {
  const h = await setup(), binding = createFixedViewBinding(h.config), original = cloneHistory(h.config);
  frozen(binding); assert.deepEqual(binding.config, original); assert.equal(typeof binding.digest, 'string');
  await h.service.revoke(h.grant.credential);
  const before = cloneHistory(h.store.snapshot());
  for (const mutate of [
    config => { config.realmId = 'other-realm'; },
    config => { config.queries[0].source.modelVersion = 'other-model'; },
    config => { config.maxViewsPerGrant++; },
    config => { config.limits.maxRows++; },
    config => { config.queries[0].query.asset.symbol = 'OTHER'; },
  ]) {
    const changed = cloneHistory(original); mutate(changed);
    await assert.rejects(h.store.transact(createFixedViewBinding(changed), 'observe', () => null));
  }
  h.config.realmId = 'mutated-config'; h.config.queries[0].source.modelVersion = 'mutated-model';
  assert.deepEqual(binding.config, original); assert.deepEqual(h.store.snapshot(), before);
  const other = new FixedParticipationViewService(h.store, original);
  const grant = reply(await h.store.issueTestGrant('alice'), 'granted');
  reply(await other.reserve(grant.credential, { viewId: 'new', queryId: 'query-one' }, h.input.expected), 'pending');
});

test('FV36 ordinary getters toJSON and hostile proxy errors do not become executable input or leak exceptions', async () => {
  const h = await setup(); let calls = 0;
  const expected = cloneHistory(h.input.expected);
  Object.defineProperty(expected, 'captureId', { enumerable: true, get() { calls++; throw Error('private capture'); } });
  failure(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'query-one' }, expected), 'invalid');
  const handle = await reserve(h), packet = cloneHistory(h.input.packet);
  Object.defineProperty(packet, 'toJSON', { enumerable: true, value() { calls++; throw Error('private serializer'); } });
  failure(await h.service.publish(h.grant.credential, handle, packet));
  assert.equal(calls, 0);
  const thrownValue = new Proxy({}, { getPrototypeOf() { throw Error('sensitive thrown prototype'); } });
  const hostile = new Proxy(h.input.packet, { ownKeys() { throw thrownValue; } });
  failure(await h.service.publish(h.grant.credential, handle, hostile));
  reply(await h.service.observe(h.grant.credential, handle), 'pending');
});

test('FV37 detached inputs snapshots and outputs cannot alter reserved or ready state', async () => {
  const h = await setup(), expected = cloneHistory(h.input.expected);
  const handle = reply(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'query-one' }, expected), 'pending').handle;
  expected.captureId = 'different'; expected.requests.length = 0;
  reply(await h.service.publish(h.grant.credential, handle, h.input.packet), 'ready');
  const page = reply(await h.service.read(h.grant.credential, handle, 0), 'page'), saved = cloneHistory(page);
  const snapshot = h.store.snapshot(); frozen(snapshot);
  assert.equal(JSON.stringify(snapshot).includes(h.grant.credential), false);
  assert.throws(() => { snapshot.grants.length = 0; }, TypeError);
  h.input.packet.pages[0].items[0].amountAtoms = '1';
  assert.deepEqual(page, saved);
  assert.equal((await h.service.read(h.grant.credential, handle, 0)).page.items[0].amountAtoms, '2000000');
});

test('FV38 store transactions reject async or corrupt staged work and detach retained references', async () => {
  const h = await setup(), binding = createFixedViewBinding(h.config), before = cloneHistory(h.store.snapshot());
  await assert.rejects(h.store.transact(binding, 'observe', async state => { state.sequence++; return null; }));
  assert.deepEqual(h.store.snapshot(), before);
  await assert.rejects(h.store.transact(binding, 'observe', state => { state.realmId = 'other'; return null; }));
  assert.deepEqual(h.store.snapshot(), before);
  let retainedState, retainedResult;
  const result = await h.store.transact(binding, 'observe', state => {
    retainedState = state; retainedResult = { values: ['safe'] }; return retainedResult;
  });
  retainedState.sequence = 0; retainedState.grants.length = 0; retainedResult.values.push('changed');
  assert.deepEqual(result, { values: ['safe'] }); frozen(result);
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV39 sequence exhaustion fails without resetting identity history or evicting data', async () => {
  const h = await setup(), binding = createFixedViewBinding(h.config);
  await h.store.transact(binding, 'observe', state => { state.sequence = Number.MAX_SAFE_INTEGER; return null; });
  const before = cloneHistory(h.store.snapshot());
  failure(await h.service.reserve(h.grant.credential, { viewId: 'view-one', queryId: 'query-one' }, h.input.expected), 'capacity');
  failure(await h.store.issueTestGrant('alice'), 'capacity');
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV40 fixed views never change confirmed local financial state or poll a source', async () => {
  const ledger = participationHarness(); ledger.buy(); const before = cloneHistory(ledger.ledger.read());
  const h = await setup(), handle = await ready(h);
  for (let index = 0; index < 3; index++) {
    reply(await h.service.observe(h.grant.credential, handle), 'ready');
    reply(await h.service.read(h.grant.credential, handle, index % 2), 'page');
  }
  await h.service.release(h.grant.credential, handle); await h.service.revoke(h.grant.credential);
  assert.deepEqual(ledger.ledger.read(), before);
});

test('FV41 query profiles cannot alias the same account ID across different scenario scopes', () => {
  const original = configFor();
  const second = cloneHistory(original.queries[0]); second.queryId = 'other-query';
  second.query.scope.scenarioId = 'other-scenario';
  second.query.viewer.scope.scenarioId = 'other-scenario';
  second.query.round.scope.scenarioId = 'other-scenario';
  second.query.asset.scope.scenarioId = 'other-scenario';
  const crossed = { ...original, queries: [...original.queries, second] };
  assert.throws(() => createFixedViewBinding(crossed));
  for (const key of ['viewer', 'round', 'asset']) {
    const mismatched = configFor(); mismatched.queries[0].query[key].scope.scenarioId = 'other-scenario';
    assert.throws(() => createFixedViewBinding(mismatched));
  }
});

test('FV42 deleting all grants preserves the realm binding and monotonically allocated identities', async () => {
  const h = await setup(), old = await ready(h), previous = h.store.snapshot().sequence;
  reply(await h.service.revoke(h.grant.credential), 'revoked');
  assert.deepEqual(h.store.snapshot().grants, []);
  assert.equal(h.store.snapshot().sequence, previous);
  const next = reply(await h.store.issueTestGrant('alice'), 'granted');
  assert.ok(BigInt(next.grantId) > BigInt(previous));
  const handle = await reserve(h, 'view-one', h.input, h.service, next.credential);
  assert.ok(handle.generation > old.generation);
  assert.ok(BigInt(handle.generation) > BigInt(next.grantId));
  failure(await h.service.observe(next.credential, old), 'stale');
});

test('FV43 malformed handles cannot omit required fields or add caller-chosen authority', async () => {
  const h = await setup(), handle = await ready(h), before = cloneHistory(h.store.snapshot());
  const candidates = [undefined, null, {}, [], { ...handle, extra: 'sensitive' },
    ...[0, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(generation => ({ ...handle, generation }))];
  for (const field of Object.keys(handle)) {
    const omitted = { ...handle }; delete omitted[field]; candidates.push(omitted);
  }
  for (const candidate of candidates) for (const call of [
    () => h.service.observe(h.grant.credential, candidate),
    () => h.service.read(h.grant.credential, candidate, 0),
    () => h.service.publish(h.grant.credential, candidate, h.input.packet),
    () => h.service.refresh(h.grant.credential, candidate, h.input.expected),
    () => h.service.release(h.grant.credential, candidate),
  ]) failure(await call());
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV44 a service with mismatched full configuration cannot access an existing realm', async () => {
  const h = await setup(), handle = await ready(h), config = cloneHistory(h.config);
  config.maxViewsPerGrant++;
  const other = new FixedParticipationViewService(h.store, config), before = cloneHistory(h.store.snapshot());
  failure(await other.observe(h.grant.credential, handle), 'binding-mismatch');
  failure(await other.read(h.grant.credential, handle, 0), 'binding-mismatch');
  failure(await other.publish(h.grant.credential, handle, h.input.packet), 'binding-mismatch');
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV45 read-final also checks the exact stored capture after trusted storage replacement', async () => {
  const h = await setup(), handle = await ready(h), wrapper = pauseStore(h.store);
  const delayed = new FixedParticipationViewService(wrapper, h.config), gate = wrapper.pause('read-final');
  const pending = delayed.read(h.grant.credential, handle, 0);
  await gate.arrived;
  await h.store.transact(createFixedViewBinding(h.config), 'observe', state => {
    const view = state.grants[0].views[0];
    assert.ok(view.encoded.includes('mock-buy-one'));
    view.encoded = view.encoded.replace('mock-buy-one', 'replaced-transaction');
    return null;
  });
  gate.release(); failure(await pending);
  assert.equal((await h.service.read(h.grant.credential, handle, 0)).page.items[0].transactionId, 'replaced-transaction');
});

test('FV46 raw transactions cannot lower sequence even when remaining identities would still fit', async () => {
  const h = await setup(); await ready(h);
  const binding = createFixedViewBinding(h.config);
  await h.store.transact(binding, 'observe', state => { state.sequence += 10; return null; });
  const before = cloneHistory(h.store.snapshot());
  await assert.rejects(h.store.transact(binding, 'observe', state => { state.sequence--; return null; }));
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV47 corrupt ready captures and mismatched reserved profiles cannot enter committed storage', async () => {
  const h = await setup(); await ready(h);
  const binding = createFixedViewBinding(h.config), before = cloneHistory(h.store.snapshot());
  for (const mutate of [
    view => { view.encoded = '{bad-json'; },
    view => { view.encoded = view.encoded.replace('mock-buy-one', ''); },
    view => { view.expected.query.asset.decimals = 18; },
    view => { view.expected.source.deploymentId = 'other-deployment'; },
    view => { view.expected.captureId = 'different-capture'; },
  ]) {
    await assert.rejects(h.store.transact(binding, 'observe', state => { mutate(state.grants[0].views[0]); return null; }));
    assert.deepEqual(h.store.snapshot(), before);
  }
});

test('FV48 rejected asynchronous work is refused without an unhandled rejection or state commit', async () => {
  const h = await setup(), binding = createFixedViewBinding(h.config), before = cloneHistory(h.store.snapshot());
  const callbacks = [
    async state => { state.sequence++; throw Error('private async callback'); },
    state => { state.sequence++; return Promise.reject(Error('private rejected promise')); },
  ];
  for (const work of callbacks) {
    await assert.rejects(h.store.transact(binding, 'observe', work));
    assert.deepEqual(h.store.snapshot(), before);
  }
  // Node's test runner also fails this case if rejected work escapes as an unhandled rejection.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.store.snapshot(), before);
});

test('FV49 nested raw transactions are queued so outer staged state cannot reinstall a revoked grant', async () => {
  const h = await setup(); await ready(h);
  const binding = createFixedViewBinding(h.config), before = cloneHistory(h.store.snapshot()), order = [];
  let nested;
  const outer = await h.store.transact(binding, 'observe', state => {
    order.push('outer-start');
    nested = h.store.transact(binding, 'revoke', current => {
      order.push('nested');
      current.grants = current.grants.filter(grant => grant.grantId !== h.grant.grantId);
      return 'nested-revoked';
    });
    nested.catch(() => {});
    state.sequence++;
    order.push('outer-end');
    return 'outer-committed';
  });
  assert.equal(outer, 'outer-committed');
  assert.equal(await nested, 'nested-revoked');
  assert.deepEqual(order, ['outer-start', 'outer-end', 'nested']);
  assert.equal(h.store.snapshot().sequence, before.sequence + 1);
  assert.deepEqual(h.store.snapshot().grants, []);
  failure(await h.service.revoke(h.grant.credential), 'unauthorized');
});
