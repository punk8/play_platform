import test from 'node:test';
import assert from 'node:assert/strict';
import { MarkerResponseGate } from '../src/adapters/client/marker-response-gate.ts';
import { virtualAccount } from '../src/modules/foundation/references.ts';
import { queryFailure, MockQueryError } from '../src/adapters/mock/query-errors.ts';
import { clone, deferred, queryRequest, responseSetup, scope } from './client-response-fixtures.mjs';
import { block } from './mock-state-fixtures.mjs';

test('FT09: a current response is accepted once and obsolete duplicates cannot update the result', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  const accepted = gate.receivePage(ticket, clone(page));
  assert.equal(accepted.kind, 'accepted');
  assert.deepEqual(accepted.page, page);
  assert.equal(gate.receivePage(ticket, page).kind, 'ignored');
  assert.equal(gate.receiveTransportFailure(ticket).kind, 'ignored');
});

test('FT09: switching the viewer suppresses late successes and errors from the former viewer', () => {
  const { query, request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const old = gate.begin(request);
  const nextRequest = queryRequest({ requestId: 'bob-query', viewer: virtualAccount(scope, 'bob') });
  const next = gate.begin(nextRequest);
  assert.equal(gate.receivePage(old, page).kind, 'ignored');
  assert.equal(gate.receiveError(old, queryFailure(request.requestId, new MockQueryError('SOURCE_UNAVAILABLE'))).kind, 'ignored');
  assert.equal(gate.receivePage(next, query.read(scope, nextRequest)).kind, 'accepted');
});

test('FT09: changing scenario, environment, filters or sorting invalidates prior request tickets', () => {
  const { request, page } = responseSetup();
  for (const patch of [
    { scope: { ...scope, scenarioId: 'next' }, viewer: virtualAccount({ ...scope, scenarioId: 'next' }, 'alice') },
    { scope: { ...scope, scenarioRevision: 1 }, viewer: virtualAccount({ ...scope, scenarioRevision: 1 }, 'alice') },
    { scope: { ...scope, environmentId: 'next' }, viewer: virtualAccount({ ...scope, environmentId: 'next' }, 'alice') },
    { filter: { marker: 'repeat', blockHash: null } }, { sort: 'source-desc' }, { pageSize: 3 },
  ]) {
    const gate = new MarkerResponseGate();
    const old = gate.begin(request);
    gate.begin(queryRequest(patch));
    assert.equal(gate.receivePage(old, page).kind, 'ignored');
  }
});

test('FT09: switching away and back cannot revive an old request, even when its request ID is reused', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const old = gate.begin(request);
  gate.begin(queryRequest({ viewer: virtualAccount(scope, 'bob') }));
  const latest = gate.begin(request);
  assert.equal(gate.receivePage(old, page).kind, 'ignored');
  assert.equal(gate.receivePage(latest, page).kind, 'accepted');
});

test('FT09: a newer refresh of the same query wins over an older refresh that finishes later', async () => {
  const { request, page, source, projection, query } = responseSetup();
  const gate = new MarkerResponseGate();
  const old = gate.begin(request);
  const pendingOld = deferred();
  source.add(block('new', 3, 'b', ['arrived-later']));
  projection.sync({ requestId: 'new-source', targetHead: 'new', expectedRevision: 0 });
  const freshRequest = queryRequest({ requestId: 'refresh' });
  const latest = gate.begin(freshRequest);
  const freshPage = query.read(scope, freshRequest);
  let visible;
  const apply = (ticket, response) => {
    const result = gate.receivePage(ticket, response);
    if (result.kind === 'accepted') visible = result.page;
  };
  const oldWork = pendingOld.promise.then((response) => apply(old, response));
  apply(latest, freshPage);
  pendingOld.resolve(page);
  await oldWork;
  assert.equal(visible.snapshot.snapshotId, freshPage.snapshot.snapshotId);
  assert.equal(visible.snapshot.projectionRevision, 1);
  assert.equal(visible.page.total, 6);
});

test('FT09: late transport failures cannot replace a newer success or create an unhandled rejection', async () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const old = gate.begin(request);
  const task = deferred();
  let outcome;
  const oldWork = task.promise.catch(() => { outcome = gate.receiveTransportFailure(old); });
  const current = gate.begin(request);
  assert.equal(gate.receivePage(current, page).kind, 'accepted');
  task.reject(new Error('test-secret-network'));
  await oldWork;
  assert.equal(outcome.kind, 'ignored');
});

test('FT09: explicit invalidation covers disconnects or view changes that do not start another request', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  gate.invalidate();
  gate.invalidate();
  assert.equal(gate.receivePage(ticket, page).kind, 'ignored');
  assert.equal(gate.receiveTransportFailure(ticket).kind, 'ignored');
  assert.equal(gate.receivePage(gate.begin(request), page).kind, 'accepted');
});

test('FT09: cancelling an old request cannot cancel a newer one; disposal prevents reuse', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const old = gate.begin(request);
  const current = gate.begin(request);
  assert.equal(gate.cancel(old), false);
  assert.equal(gate.receivePage(current, page).kind, 'accepted');
  const last = gate.begin(request);
  assert.equal(gate.cancel(last), true);
  assert.equal(gate.receivePage(last, page).kind, 'ignored');
  gate.dispose();
  assert.throws(() => gate.begin(request));
});

test('FT09: different view slots and cloned ticket objects cannot interfere with one another', () => {
  const { request, page } = responseSetup();
  const first = new MarkerResponseGate();
  const second = new MarkerResponseGate();
  const one = first.begin(request);
  const two = second.begin(request);
  assert.equal(first.receivePage(two, page).kind, 'ignored');
  assert.equal(first.receivePage({ ...one }, page).kind, 'ignored');
  assert.equal(first.receivePage(one, page).kind, 'accepted');
  assert.equal(second.receivePage(two, page).kind, 'accepted');
});

test('FT09: ignored responses are not parsed or inspected, including their accessors', () => {
  const { request } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  gate.invalidate();
  let touched = false;
  const payload = {};
  Object.defineProperty(payload, 'schemaVersion', { get() { touched = true; throw new Error('must not run'); } });
  assert.equal(gate.receivePage(ticket, payload).kind, 'ignored');
  assert.equal(gate.receiveError(ticket, payload).kind, 'ignored');
  assert.equal(touched, false);
});

test('FT09: response identity mismatches are rejected without consuming the matching current request', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  for (const patch of [{ requestId: 'wrong' }, { query: { ...page.query, viewer: virtualAccount(scope, 'bob') } }, { query: { ...page.query, pageSize: 3 } }]) {
    assert.equal(gate.receivePage(ticket, { ...page, ...patch }).kind, 'rejected');
  }
  assert.equal(gate.receivePage(ticket, page).kind, 'accepted');
});

test('FT08/FT09: continuation responses must keep the expected snapshot, cursor, total and offset', () => {
  const { query, request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const nextRequest = { ...request, cursor: page.page.nextCursor };
  const ticket = gate.begin(nextRequest, page);
  const nextPage = query.read(scope, nextRequest);
  for (const mutate of [
    (copy) => { copy.snapshot.snapshotId = 'other'; },
    (copy) => { copy.snapshot.projectionRevision++; },
    (copy) => { copy.snapshot.observedAtMs++; },
    (copy) => { copy.page.cursor = 'other'; },
    (copy) => { copy.page.total++; },
    (copy) => { copy.page.offset = 0; },
  ]) {
    const bad = clone(nextPage); mutate(bad);
    assert.equal(gate.receivePage(ticket, bad).kind, 'rejected');
  }
  assert.equal(gate.receivePage(ticket, nextPage).kind, 'accepted');
  const retry = gate.begin({ ...request, cursor: page.page.cursor }, page);
  assert.equal(gate.receivePage(retry, page).kind, 'accepted');
});

test('FT08/FT09: fresh queries require the first page; continuations require matching prior-page evidence', () => {
  const { query, request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const nextRequest = { ...request, cursor: page.page.nextCursor };
  assert.throws(() => gate.begin(nextRequest));
  assert.throws(() => gate.begin({ ...nextRequest, cursor: 'unrelated' }, page));
  assert.throws(() => gate.begin({ ...nextRequest, sort: 'source-desc' }, page));
  assert.throws(() => gate.begin(request, page));
  assert.equal(gate.receivePage(gate.begin(request), query.read(scope, nextRequest)).kind, 'rejected');
});

test('FT09: valid current server errors are accepted as safe codes, never as raw message or stack', () => {
  const { request } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  const raw = clone(queryFailure(request.requestId, new MockQueryError('SOURCE_UNAVAILABLE')));
  raw.error.message = 'test-secret-content';
  const accepted = gate.receiveError(ticket, raw);
  assert.deepEqual(accepted, { kind: 'accepted-error', requestId: request.requestId, code: 'SOURCE_UNAVAILABLE' });
  assert.ok(!JSON.stringify(accepted).includes('test-secret'));
  assert.equal(gate.receiveError(ticket, raw).kind, 'ignored');
});

test('FT09: malformed or uncorrelated errors are rejected; current transport failure is explicitly separate', () => {
  const { request } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  for (const raw of [
    { schemaVersion: 1, requestId: 'other', error: { code: 'INTERNAL_ERROR', message: 'test' } },
    { schemaVersion: 1, requestId: request.requestId, error: { code: 'invented', message: 'test' } },
  ]) assert.equal(gate.receiveError(ticket, raw).kind, 'rejected');
  assert.deepEqual(gate.receiveTransportFailure(ticket), { kind: 'accepted-transport-error', requestId: request.requestId });
});

test('FT09: invalid new requests cannot disturb the current ticket and accepted values are immutable', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  assert.throws(() => gate.begin({ ...request, sort: 'invalid' }));
  request.filter.marker = 'changed';
  assert.equal(ticket.request.filter.marker, null);
  const raw = clone(page);
  const result = gate.receivePage(ticket, raw);
  raw.items[0].marker = 'changed';
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.page.items[0]));
  assert.equal(result.page.items[0].marker, 'repeat');
});

test('review regression: disposal, invalidation or a newer request during setup cannot revive the old attempt', () => {
  const { request, page } = responseSetup();
  for (const action of ['dispose', 'invalidate', 'begin']) {
    const gate = new MarkerResponseGate();
    let latest;
    let entered = false;
    const proxy = new Proxy(request, { getPrototypeOf(target) {
      if (!entered) {
        entered = true;
        if (action === 'begin') latest = gate.begin(request);
        else gate[action]();
      }
      return Reflect.getPrototypeOf(target);
    } });
    assert.throws(() => gate.begin(proxy));
    assert.equal(gate.receivePage({ request }, page).kind, 'ignored');
    if (latest) assert.equal(gate.receivePage(latest, page).kind, 'accepted');
  }
});

test('FT09: a newer request started during response validation still wins over the reentrant old response', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const old = gate.begin(request);
  let latest;
  const proxy = new Proxy(page, { getPrototypeOf(target) {
    if (!latest) latest = gate.begin(request);
    return Reflect.getPrototypeOf(target);
  } });
  assert.equal(gate.receivePage(old, proxy).kind, 'ignored');
  assert.equal(gate.receivePage(latest, page).kind, 'accepted');
});

test('FT09: malformed active error accessors are rejected without running or consuming the request', () => {
  const { request, page } = responseSetup();
  const gate = new MarkerResponseGate();
  const ticket = gate.begin(request);
  let touched = false;
  const error = { code: 'INTERNAL_ERROR' };
  Object.defineProperty(error, 'message', { enumerable: true, get() { touched = true; return 'test-secret'; } });
  assert.equal(gate.receiveError(ticket, { schemaVersion: 1, requestId: request.requestId, error }).kind, 'rejected');
  assert.equal(touched, false);
  assert.equal(gate.receivePage(ticket, page).kind, 'accepted');
});
