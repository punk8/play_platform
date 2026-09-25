import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBlockArchive } from '../src/adapters/mock/block-archive.ts';
import { scope } from './mock-fixtures.mjs';
import { anchor, block } from './mock-state-fixtures.mjs';

test('FT07: sealed block paths require contiguous heights and known parents', () => {
  const archive = new MemoryBlockArchive(scope, anchor);
  archive.add(block('a', 1, 'mock-root', ['one']));
  archive.add(block('b', 2, 'a', []));
  assert.deepEqual(archive.pathTo('b').map((b) => b.blockHash), ['a', 'b']);
  assert.deepEqual(archive.pathTo('mock-root'), []);
  assert.throws(() => archive.add(block('bad', 4, 'b')), { code: 'INVALID_BLOCK' });
  assert.throws(() => archive.add(block('missing', 2, 'unknown')), { code: 'SOURCE_MISSING' });
  assert.equal(archive.size, 2);
});

test('FT07: alternate branches share an ancestor without overwriting original events', () => {
  const archive = new MemoryBlockArchive(scope, anchor);
  archive.add(block('a', 1, 'mock-root', ['one']));
  archive.add(block('b', 2, 'a', ['old']));
  archive.add(block('c', 2, 'a', ['new']));
  assert.equal(archive.pathTo('b')[1].events[0].payload.marker, 'old');
  assert.equal(archive.pathTo('c')[1].events[0].payload.marker, 'new');
  assert.equal(archive.size, 3);
});

test('FT06/FT07: sealing is immutable, normalized duplicates are harmless and conflicting content fails', () => {
  const archive = new MemoryBlockArchive(scope, anchor);
  const input = block('a', 1, 'mock-root', ['one', 'two']);
  const first = archive.add(input);
  assert.equal(archive.add({ ...input, events: [...input.events].reverse() }), first);
  assert.equal(archive.add({ ...input, events: [...input.events, input.events[0]] }), first);
  assert.throws(() => archive.add(block('a', 1, 'mock-root', ['changed'])), { code: 'SOURCE_CONFLICT' });
  input.events[0].payload.marker = 'mutated';
  assert.equal(first.events[0].payload.marker, 'one');
  assert.ok(Object.isFrozen(first.events));
});

test('FT07: incomplete blocks and events bound to another block or scope are rejected', () => {
  const archive = new MemoryBlockArchive(scope, anchor);
  const input = block('a', 1, 'mock-root', ['one']);
  for (const patch of [{ completeness: 'partial' }, { sourceKind: 'chain' }, { blockHash: 'mock-root' }, { scope: { ...scope, scenarioRevision: 1 } }]) assert.throws(() => archive.add({ ...input, ...patch }));
  assert.throws(() => archive.add({ ...input, events: [{ ...input.events[0], blockHash: 'different' }] }), { code: 'INVALID_BLOCK' });
  assert.equal(archive.size, 0);
});

test('review regression: metadata that cannot be fingerprinted is rejected on the first seal', () => {
  const large = '9'.repeat(70000);
  const archive = new MemoryBlockArchive(scope, { blockNumber: large, blockHash: 'huge-anchor' });
  const next = (BigInt(large) + 1n).toString();
  assert.throws(() => archive.add(block('too-large', next, 'huge-anchor')), { code: 'INVALID_INPUT' });
  assert.equal(archive.size, 0);
});
