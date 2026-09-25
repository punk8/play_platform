import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { MemoryBlockArchive } from '../src/adapters/mock/block-archive.ts';
import { MarkerProjection } from '../src/adapters/mock/marker-projection.ts';
import { MemoryMarkerQuery } from '../src/adapters/mock/marker-query.ts';
import { scope, actor } from './mock-fixtures.mjs';
import { anchor, block } from './mock-state-fixtures.mjs';

export const queryRequest = (patch = {}) => ({
  requestId: 'query-1', scope, viewer: actor, filter: { marker: null, blockHash: null },
  sort: 'source-asc', pageSize: 2, cursor: null, ...patch,
});

export const querySetup = (limits = { maxSnapshots: 10, maxPageSize: 4 }) => {
  const store = new MemorySnapshotStore();
  const source = new MemoryBlockArchive(scope, anchor);
  source.add(block('a', 1, 'mock-root', ['repeat', 'second', 'repeat']));
  source.add(block('b', 2, 'a', ['fourth', 'fifth']));
  const projection = new MarkerProjection(store, source, 'query-fixture');
  projection.sync({ requestId: 'initial', targetHead: 'b', expectedRevision: null });
  let reads = 0;
  let now = 1000;
  let offline = false;
  const reader = { read() { reads++; if (offline) throw new Error('test-secret-storage'); return projection.read(); } };
  const query = new MemoryMarkerQuery(reader, scope, limits, () => now);
  return { store, source, projection, reader, query, reads: () => reads, setTime: (time) => { now = time; }, setOffline: (value) => { offline = value; } };
};
