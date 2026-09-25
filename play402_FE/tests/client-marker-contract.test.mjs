import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkerPage, markerViewKey } from '../src/adapters/client/marker-view-contract.ts';
import { clone, responseSetup } from './client-response-fixtures.mjs';
import { virtualAccount } from '../src/modules/foundation/references.ts';

test('WP06: client page parsing round-trips the existing query representation as independent frozen data', () => {
  const { page } = responseSetup();
  const raw = clone(page);
  const parsed = parseMarkerPage(raw);
  assert.deepEqual(parsed, page);
  raw.query.filter.marker = 'changed';
  assert.equal(parsed.query.filter.marker, null);
  assert.ok(Object.isFrozen(parsed.page) && Object.isFrozen(parsed.snapshot) && Object.isFrozen(parsed.query));
});

test('WP06: view identity keys bind scope, viewer, filter, sort and page size but not property order', () => {
  const { page } = responseSetup();
  const key = markerViewKey(page.query);
  assert.equal(key, markerViewKey({ ...page.query, filter: { blockHash: null, marker: null } }));
  for (const patch of [{ viewer: virtualAccount(page.query.scope, 'bob') }, { sort: 'source-desc' }, { pageSize: 3 }, { filter: { marker: 'repeat', blockHash: null } }]) {
    assert.notEqual(markerViewKey({ ...page.query, ...patch }), key);
  }
});

test('WP06: malformed source identity, schema, snapshot and pagination metadata are rejected', () => {
  const { page } = responseSetup();
  const patches = [
    { schemaVersion: 2 }, { snapshot: { ...page.snapshot, sourceKind: 'testnet' } },
    { snapshot: { ...page.snapshot, executionKind: 'funds' } }, { snapshot: { ...page.snapshot, freshness: 'current' } },
    { snapshot: { ...page.snapshot, observedAtMs: -1 } }, { snapshot: { ...page.snapshot, projectionRevision: 0.5 } },
    { page: { ...page.page, offset: -1 } }, { page: { ...page.page, total: 1 } },
    { page: { ...page.page, nextCursor: null } }, { page: { ...page.page, nextCursor: page.page.cursor } },
    { items: [] }, { items: [page.items[0], page.items[0]] }, { unexpected: 'secret' },
  ];
  for (const patch of patches) assert.throws(() => parseMarkerPage({ ...page, ...patch }));
});

test('WP06: records cannot contradict the declared technical filter or carry extra payload fields', () => {
  const { page } = responseSetup();
  assert.throws(() => parseMarkerPage({ ...page, query: { ...page.query, filter: { marker: 'absent', blockHash: null } } }));
  assert.throws(() => parseMarkerPage({ ...page, query: { ...page.query, filter: { marker: null, blockHash: 'absent' } } }));
  assert.throws(() => parseMarkerPage({ ...page, items: [{ ...page.items[0], amount: '100' }, page.items[1]] }));
});

test('WP06: getters, sparse arrays and custom iterators never execute while validating page data', () => {
  const { page } = responseSetup();
  let touched = false;
  const raw = clone(page);
  Object.defineProperty(raw.snapshot, 'snapshotId', { get() { touched = true; return 'bad'; } });
  assert.throws(() => parseMarkerPage(raw));
  assert.throws(() => parseMarkerPage({ ...page, items: Array(2) }));
  const items = [...page.items];
  Object.defineProperty(items, Symbol.iterator, { value() { touched = true; return [].values(); } });
  assert.throws(() => parseMarkerPage({ ...page, items }));
  assert.equal(touched, false);
});

test('WP06: the client parser accepts actual empty, last and reverse-order pages from the query adapter', () => {
  const { query, request } = responseSetup();
  for (const patch of [{ sort: 'source-desc' }, { pageSize: 1 }, { filter: { marker: 'absent', blockHash: null } }]) {
    let cursor = null;
    let count = 0;
    do {
      assert.ok(count++ < 6);
      const page = query.read(request.scope, { ...request, ...patch, cursor });
      assert.deepEqual(parseMarkerPage(clone(page)), page);
      cursor = page.page.nextCursor;
    } while (cursor !== null);
  }
});
