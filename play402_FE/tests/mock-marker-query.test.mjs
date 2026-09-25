import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryMarkerQuery } from '../src/adapters/mock/marker-query.ts';
import { virtualAccount } from '../src/modules/foundation/references.ts';
import { scope } from './mock-fixtures.mjs';
import { block } from './mock-state-fixtures.mjs';
import { queryRequest, querySetup } from './mock-query-fixtures.mjs';

test('FT08: first query identifies its fixed snapshot, source version, time and explicit page cursor', () => {
  const { query, reads } = querySetup();
  const first = query.read(scope, queryRequest());
  assert.equal(first.requestId, 'query-1');
  assert.equal(first.snapshot.projectionRevision, 0);
  assert.equal(first.snapshot.projectionCursor.blockHash, 'b');
  assert.equal(first.snapshot.observedAtMs, 1000);
  assert.equal(first.snapshot.consistency, 'fixed-snapshot');
  assert.equal(first.snapshot.freshness, 'not-rechecked');
  assert.equal(first.snapshot.executionKind, 'no-funds-test');
  assert.equal(first.page.total, 5);
  assert.equal(first.page.offset, 0);
  assert.ok(first.page.cursor && first.page.nextCursor);
  assert.equal(reads(), 1);
});

test('FT08: all pages preserve source order and repeated values without duplicate or missing event identities', () => {
  const { query, projection } = querySetup();
  let page = query.read(scope, queryRequest());
  const rows = [...page.items];
  while (page.page.nextCursor) {
    page = query.read(scope, queryRequest({ cursor: page.page.nextCursor }));
    rows.push(...page.items);
  }
  assert.deepEqual(rows, projection.read().state.rows);
  assert.equal(new Set(rows.map((row) => row.eventId)).size, 5);
  assert.equal(page.items.length, 1);
  assert.equal(page.page.nextCursor, null);
});

test('FT08: new source records appear only in a refreshed query, not in existing pages', () => {
  const { query, source, projection, setTime } = querySetup();
  const first = query.read(scope, queryRequest());
  source.add(block('c', 3, 'b', ['later']));
  projection.sync({ requestId: 'advance', targetHead: 'c', expectedRevision: 0 });
  setTime(2000);
  const old = query.read(scope, queryRequest({ cursor: first.page.nextCursor }));
  assert.deepEqual(old.snapshot, first.snapshot);
  assert.equal(old.page.total, 5);
  const fresh = query.read(scope, queryRequest());
  assert.equal(fresh.page.total, 6);
  assert.equal(fresh.snapshot.projectionRevision, 1);
  assert.equal(fresh.snapshot.observedAtMs, 2000);
  assert.notEqual(fresh.snapshot.snapshotId, first.snapshot.snapshotId);
});

test('FT07/FT08: a branch switch does not rewrite a captured query or claim it is current', () => {
  const { query, source, projection } = querySetup();
  const first = query.read(scope, queryRequest({ pageSize: 3 }));
  source.add(block('fork', 2, 'a', ['replacement']));
  projection.sync({ requestId: 'fork', targetHead: 'fork', expectedRevision: 0 });
  const old = query.read(scope, queryRequest({ pageSize: 3, cursor: first.page.nextCursor }));
  assert.deepEqual(old.items.map((row) => row.marker), ['fourth', 'fifth']);
  assert.equal(old.snapshot.projectionCursor.blockHash, 'b');
  assert.equal(old.snapshot.freshness, 'not-rechecked');
  const fresh = query.read(scope, queryRequest({ pageSize: 3 }));
  assert.equal(fresh.snapshot.projectionCursor.blockHash, 'fork');
  assert.equal(fresh.page.total, 4);
});

test('FT08: exact marker/block filters and explicit source direction are stable technical queries', () => {
  const { query } = querySetup();
  const match = query.read(scope, queryRequest({ filter: { marker: 'repeat', blockHash: 'a' }, pageSize: 1, sort: 'source-desc' }));
  const next = query.read(scope, queryRequest({ filter: { blockHash: 'a', marker: 'repeat' }, pageSize: 1, sort: 'source-desc', cursor: match.page.nextCursor }));
  assert.equal(match.page.total, 2);
  assert.equal(match.items[0].marker, next.items[0].marker);
  assert.notEqual(match.items[0].eventId, next.items[0].eventId);
  const ascending = query.read(scope, queryRequest({ filter: { marker: 'repeat', blockHash: 'a' }, pageSize: 2 }));
  assert.deepEqual([...ascending.items].reverse(), [...match.items, ...next.items]);
});

test('FT01/FT08: cursors cannot cross viewer, filter, sort or page-size bindings', () => {
  const { query } = querySetup();
  const first = query.read(scope, queryRequest());
  for (const patch of [
    { viewer: virtualAccount(scope, 'bob') }, { filter: { marker: 'repeat', blockHash: null } },
    { filter: { marker: null, blockHash: 'a' } }, { sort: 'source-desc' }, { pageSize: 3 },
  ]) assert.throws(() => query.read(scope, queryRequest({ cursor: first.page.nextCursor, ...patch })), { code: 'QUERY_MISMATCH' });
  assert.equal(query.read(scope, queryRequest({ cursor: first.page.nextCursor })).page.offset, 2);
});

test('FT01: both trusted and presented scenario identities are checked before source or cache access', () => {
  const { query, reads } = querySetup();
  const first = query.read(scope, queryRequest());
  for (const patch of [{ scenarioId: 'other' }, { scenarioRevision: 1 }, { environmentId: 'other' }]) {
    const changed = { ...scope, ...patch };
    assert.throws(() => query.read(changed, queryRequest({ cursor: first.page.nextCursor })), { code: 'CONTEXT_MISMATCH' });
    assert.throws(() => query.read(scope, queryRequest({ scope: changed, viewer: virtualAccount(changed, 'alice') })), { code: 'CONTEXT_MISMATCH' });
  }
  assert.equal(reads(), 1);
});

test('FT08: a cursor is instance-local, opaque, and cannot become a new query when unavailable', () => {
  const { query, reads } = querySetup();
  const first = query.read(scope, queryRequest());
  const other = querySetup();
  for (const cursor of ['invented', first.page.nextCursor + '-changed']) {
    assert.throws(() => query.read(scope, queryRequest({ cursor })), { code: 'CURSOR_UNAVAILABLE' });
  }
  assert.throws(() => other.query.read(scope, queryRequest({ cursor: first.page.nextCursor })), { code: 'CURSOR_UNAVAILABLE' });
  assert.equal(other.reads(), 0);
  assert.equal(reads(), 1);
  assert.ok(!first.page.nextCursor.includes('alice'));
});

test('FT08: retrying a page reuses its continuation and snapshot but echoes the new request ID', () => {
  const { query, reads, setTime } = querySetup({ maxSnapshots: 1, maxPageSize: 4 });
  const first = query.read(scope, queryRequest());
  setTime(5000);
  for (let i = 0; i < 10; i++) {
    const repeated = query.read(scope, queryRequest({ requestId: `retry-${i}`, cursor: first.page.cursor }));
    assert.deepEqual(repeated.items, first.items);
    assert.deepEqual(repeated.page, first.page);
    assert.deepEqual(repeated.snapshot, first.snapshot);
    assert.equal(repeated.requestId, `retry-${i}`);
  }
  assert.equal(reads(), 1);
});

test('WP05: empty query results are distinct from an uninitialized projection', () => {
  const { query } = querySetup();
  const empty = query.read(scope, queryRequest({ filter: { marker: 'absent', blockHash: null } }));
  assert.deepEqual(empty.items, []);
  assert.equal(empty.page.total, 0);
  assert.equal(empty.page.nextCursor, null);
  const uninitialized = new MemoryMarkerQuery({ read: () => null }, scope, { maxSnapshots: 1, maxPageSize: 2 }, () => 0);
  assert.throws(() => uninitialized.read(scope, queryRequest()), { code: 'SOURCE_NOT_READY' });
});

test('WP05: offline source fails refresh but cannot silently replace or erase a previously captured page', () => {
  const { query, setOffline } = querySetup();
  const first = query.read(scope, queryRequest());
  setOffline(true);
  assert.throws(() => query.read(scope, queryRequest()), { code: 'SOURCE_UNAVAILABLE' });
  const next = query.read(scope, queryRequest({ cursor: first.page.nextCursor }));
  assert.deepEqual(next.snapshot, first.snapshot);
});

test('WP05: explicit cache limits reject a new snapshot without evicting existing queries', () => {
  const { query, reads } = querySetup({ maxSnapshots: 1, maxPageSize: 4 });
  const first = query.read(scope, queryRequest());
  assert.throws(() => query.read(scope, queryRequest()), { code: 'QUERY_CAPACITY_EXCEEDED' });
  assert.equal(reads(), 1);
  assert.deepEqual(query.read(scope, queryRequest({ cursor: first.page.cursor })).snapshot, first.snapshot);
});

test('WP05: releasing a matching query frees only its cached pages, not source records or the projection', () => {
  const { query, store, source, projection } = querySetup({ maxSnapshots: 1, maxPageSize: 4 });
  const before = JSON.stringify(store.checkpoints(scope));
  const first = query.read(scope, queryRequest());
  assert.throws(() => query.release(scope, queryRequest({ cursor: first.page.cursor, viewer: virtualAccount(scope, 'bob') })), { code: 'QUERY_MISMATCH' });
  query.release(scope, queryRequest({ cursor: first.page.cursor }));
  for (const cursor of [first.page.cursor, first.page.nextCursor]) assert.throws(() => query.read(scope, queryRequest({ cursor })), { code: 'CURSOR_UNAVAILABLE' });
  assert.notEqual(query.read(scope, queryRequest()).snapshot.snapshotId, first.snapshot.snapshotId);
  assert.equal(JSON.stringify(store.checkpoints(scope)), before);
  assert.equal(projection.read().state.rows.length, 5);
  assert.equal(source.size, 2);
});

test('WP05: requests and returned snapshots are independent immutable values', () => {
  const { query } = querySetup();
  const request = queryRequest();
  const first = query.read(scope, request);
  request.filter.marker = 'changed';
  assert.equal(first.query.filter.marker, null);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.items) && Object.isFrozen(first.items[0]));
  assert.ok(Object.isFrozen(first.snapshot.projectionCursor) && Object.isFrozen(first.query.viewer.scope));
  assert.throws(() => { first.items[0].marker = 'changed'; }, TypeError);
  assert.equal(query.read(scope, queryRequest({ cursor: first.page.cursor })).items[0].marker, 'repeat');
});

test('WP05: invalid fields, accessors and page sizes never read the source or allocate a query', () => {
  const { query, reads } = querySetup();
  const cases = [{ pageSize: 0 }, { pageSize: 5 }, { pageSize: 1.5 }, { pageSize: '2' }, { sort: 'rank' }, { cursor: undefined }, { scope: { ...scope, mode: 'testnet' } }, { filter: { marker: null } }, { unexpected: true }];
  for (const patch of cases) assert.throws(() => query.read(scope, queryRequest(patch)));
  let touched = false;
  const malicious = queryRequest();
  Object.defineProperty(malicious, 'filter', { get() { touched = true; return {}; } });
  assert.throws(() => query.read(scope, malicious));
  assert.equal(touched, false);
  assert.equal(reads(), 0);
  assert.throws(() => query.release(scope, queryRequest()));
});

test('WP05: cache and page limits are explicit positive integer configuration, not product defaults', () => {
  for (const limits of [{}, { maxSnapshots: 0, maxPageSize: 1 }, { maxSnapshots: 1, maxPageSize: 0 }, { maxSnapshots: '1', maxPageSize: 2 }, { maxSnapshots: 1, maxPageSize: 1.5 }]) {
    assert.throws(() => new MemoryMarkerQuery({ read: () => null }, scope, limits, () => 0));
  }
});

test('WP05: malformed projection data is rejected before consuming cache capacity', () => {
  const { projection } = querySetup();
  const original = projection.read();
  const patches = [
    { revision: -1 }, { state: { ...original.state, schemaVersion: 2 } },
    { state: { ...original.state, scope: { ...scope, scenarioRevision: 1 } } },
    { state: { ...original.state, rows: [original.state.rows[0], original.state.rows[0]] } },
    { state: { ...original.state, appliedEventIds: [] } },
  ];
  for (const patch of patches) {
    let value = { ...original, ...patch };
    const query = new MemoryMarkerQuery({ read: () => value }, scope, { maxSnapshots: 1, maxPageSize: 2 }, () => 0);
    assert.throws(() => query.read(scope, queryRequest()), { code: 'SOURCE_INVALID' });
    value = original;
    assert.equal(query.read(scope, queryRequest()).page.total, 5);
  }
});

test('WP05: a captured query cannot be changed through a mutable source return value', () => {
  const { projection } = querySetup();
  const raw = JSON.parse(JSON.stringify(projection.read()));
  const query = new MemoryMarkerQuery({ read: () => raw }, scope, { maxSnapshots: 1, maxPageSize: 2 }, () => 0);
  const first = query.read(scope, queryRequest());
  raw.state.rows[2].marker = 'changed';
  raw.state.cursor.blockHash = 'changed';
  assert.equal(query.read(scope, queryRequest({ cursor: first.page.nextCursor })).items[0].marker, 'repeat');
  assert.equal(first.snapshot.projectionCursor.blockHash, 'b');
});

test('WP05: invalid observation time fails without caching a partially observed snapshot', () => {
  const { query, setTime } = querySetup({ maxSnapshots: 1, maxPageSize: 2 });
  setTime(-1);
  assert.throws(() => query.read(scope, queryRequest()), { code: 'SOURCE_INVALID' });
  setTime(100);
  assert.equal(query.read(scope, queryRequest()).snapshot.observedAtMs, 100);
});

test('FT08: page boundaries cover both directions, exact divisors and pages larger than the result', () => {
  for (const sort of ['source-asc', 'source-desc']) {
    for (const pageSize of [1, 2, 3, 5, 7]) {
      const { query, projection } = querySetup({ maxSnapshots: 1, maxPageSize: 7 });
      const expected = [...projection.read().state.rows];
      if (sort === 'source-desc') expected.reverse();
      let cursor = null;
      const rows = [];
      let count = 0;
      do {
        assert.ok(count++ < 6, 'pagination must terminate');
        const page = query.read(scope, queryRequest({ pageSize, sort, cursor }));
        assert.equal(page.page.offset, rows.length);
        rows.push(...page.items);
        cursor = page.page.nextCursor;
      } while (cursor !== null);
      assert.deepEqual(rows, expected);
    }
  }
});

test('WP05: releasing one snapshot leaves another independent query and its continuation intact', () => {
  const { query } = querySetup({ maxSnapshots: 2, maxPageSize: 4 });
  const first = query.read(scope, queryRequest());
  const second = query.read(scope, queryRequest());
  query.release(scope, queryRequest({ cursor: first.page.cursor }));
  assert.deepEqual(query.read(scope, queryRequest({ cursor: second.page.nextCursor })).snapshot, second.snapshot);
  assert.throws(() => query.release(scope, queryRequest({ cursor: first.page.cursor })), { code: 'CURSOR_UNAVAILABLE' });
  assert.ok(query.read(scope, queryRequest()).snapshot.snapshotId);
});

test('WP05: initialized empty source and malformed accessors are not confused with source absence', () => {
  const { projection } = querySetup();
  projection.sync({ requestId: 'anchor', targetHead: 'mock-root', expectedRevision: 0 });
  const query = new MemoryMarkerQuery(projection, scope, { maxSnapshots: 1, maxPageSize: 2 }, () => 0);
  const empty = query.read(scope, queryRequest());
  assert.deepEqual(empty.items, []);
  assert.equal(empty.snapshot.projectionCursor.blockHash, 'mock-root');
  assert.equal(empty.page.nextCursor, null);
  let touched = false;
  const bad = { revision: 0 };
  Object.defineProperty(bad, 'state', { enumerable: true, get() { touched = true; return {}; } });
  const malformed = new MemoryMarkerQuery({ read: () => bad }, scope, { maxSnapshots: 1, maxPageSize: 2 }, () => 0);
  assert.throws(() => malformed.read(scope, queryRequest()), { code: 'SOURCE_INVALID' });
  assert.equal(touched, false);
});

test('WP05: a reentrant source cannot allocate past the configured snapshot bound', () => {
  const { projection } = querySetup();
  let reentered = false;
  let inner;
  const query = new MemoryMarkerQuery({ read() {
    if (!reentered) {
      reentered = true;
      inner = query.read(scope, queryRequest({ requestId: 'inner' }));
    }
    return projection.read();
  } }, scope, { maxSnapshots: 1, maxPageSize: 2 }, () => 0);
  assert.throws(() => query.read(scope, queryRequest()), { code: 'QUERY_CAPACITY_EXCEEDED' });
  assert.deepEqual(query.read(scope, queryRequest({ cursor: inner.page.cursor })).snapshot, inner.snapshot);
});
