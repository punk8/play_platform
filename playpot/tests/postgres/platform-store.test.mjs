import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createPgStore } from '../../src/lib/platform/pg-store.ts';

/**
 * The Postgres store against a **real** database.
 *
 * `pg-store.ts` carried the note "Untested against a live database on the build machine" from K1-6 until this
 * file existed. Everything here is something a mock cannot check: the table's own CHECK constraints, the
 * unique key that makes an append idempotent, the upserts, and the fact that a rollback reaches three tables.
 *
 * Skipped, with a reason, when `DATABASE_URL` is not set — never silently passed.
 */
const url = process.env.DATABASE_URL;
const CHAIN = 46630;
const OTHER_CHAIN = 1;
const hash = (n) => `0x${String(n).padStart(64, '0')}`;
const address = (n) => `0x${String(n).padStart(40, '0')}`;

let store, other, pool;

before(async function () {
  if (!url) return;
  store = createPgStore(CHAIN);
  other = createPgStore(OTHER_CHAIN);
  const { db } = await import('../../src/lib/db.ts');
  pool = globalThis.__playpotPool;
  // A clean slate for this chain only; the other chain's rows are part of what is being tested.
  await db().execute('delete from public.platform_events');
  await db().execute('delete from public.platform_snapshots');
  await db().execute('delete from public.platform_checkpoints');
  await db().execute('delete from public.platform_cursor');
  await db().execute('delete from public.pol_leaves');
});

after(async () => { await pool?.end(); });

const skip = url ? false : 'DATABASE_URL is not set, so there is no database to test against';

/**
 * Postgres raises a check-constraint violation as SQLSTATE 23514. Drizzle wraps it, so the wrapper's message
 * is "Failed query: ..." and matching on that text would pass for any failure at all - including the query
 * being wrong. The code underneath is what says the **table** refused the value.
 */
const refusedByACheck = (error) => {
  const code = error?.cause?.code ?? error?.code;
  assert.equal(code, '23514', `expected a check-constraint violation, got ${code ?? error?.message}`);
  return true;
};

const event = (over = {}) => ({
  chainId: CHAIN, blockNumber: 100, blockHash: hash(1), txHash: hash(2), logIndex: 0,
  address: address(3), contract: 'registry', name: 'HouseRegistered', args: { houseId: 1 }, ...over,
});

test('PG01 the cursor round-trips, upserts and deletes', { skip }, async () => {
  assert.equal(await store.readCursor(), null, 'nothing indexed yet');
  await store.writeCursor({ chainId: CHAIN, blockNumber: 10, blockHash: hash(10) });
  assert.deepEqual(await store.readCursor(), { chainId: CHAIN, blockNumber: 10, blockHash: hash(10) });
  // The second write is an upsert, not a duplicate-key error.
  await store.writeCursor({ chainId: CHAIN, blockNumber: 20, blockHash: hash(20) });
  assert.equal((await store.readCursor()).blockNumber, 20);
  await store.writeCursor(null);
  assert.equal(await store.readCursor(), null, 'writing null clears it');
});

test('PG02 an append is idempotent because the table says so, not because the code remembers', { skip }, async () => {
  const first = await store.appendEvents([event(), event({ logIndex: 1 })]);
  assert.equal(first, 2, 'two new rows');
  const again = await store.appendEvents([event(), event({ logIndex: 1 })]);
  assert.equal(again, 0, 'the same two rows are not written twice');
  const mixed = await store.appendEvents([event(), event({ logIndex: 2 })]);
  assert.equal(mixed, 1, 'only the new one lands');
  assert.equal((await store.listEvents()).length, 3);
  assert.equal(await store.appendEvents([]), 0, 'an empty append touches nothing');
});

test('PG03 the database refuses what the file store would have accepted', { skip }, async () => {
  // These are the checks only a real table performs. A JSON file takes any of them without complaint.
  await assert.rejects(
    store.appendEvents([event({ logIndex: 90, address: '0xAAAA000000000000000000000000000000000000' })]),
    refusedByACheck,
    'an address that is not lower case is refused',
  );
  await assert.rejects(
    store.appendEvents([event({ logIndex: 91, address: '0xnot-an-address' })]),
    refusedByACheck,
    'and one that is not an address at all',
  );
  await assert.rejects(
    store.writeCursor({ chainId: CHAIN, blockNumber: 1, blockHash: '0xABC' }),
    refusedByACheck,
    'a block hash that is not 32 lower-case bytes is refused',
  );
});

test('PG04 events come back in block order, scoped to their own chain', { skip }, async () => {
  await store.appendEvents([event({ blockNumber: 300, logIndex: 10, txHash: hash(300) })]);
  await store.appendEvents([event({ blockNumber: 200, logIndex: 11, txHash: hash(200) })]);
  await other.appendEvents([{ ...event({ blockNumber: 250, logIndex: 12, txHash: hash(250) }), chainId: OTHER_CHAIN }]);

  const mine = await store.listEvents();
  const blocks = mine.map(e => e.blockNumber);
  assert.deepEqual([...blocks].sort((a, b) => a - b), blocks, 'in block order');
  assert.equal(mine.every(e => e.chainId === CHAIN), true, 'one chain only');
  assert.equal(mine.some(e => e.blockNumber === 250), false, 'the other chain is invisible');
  assert.equal((await other.listEvents()).length, 1, 'and it can still see its own');
});

test('PG05 a snapshot upserts rather than duplicating', { skip }, async () => {
  await store.appendSnapshot({ chainId: CHAIN, blockNumber: 400, values: { supply: '1' } });
  await store.appendSnapshot({ chainId: CHAIN, blockNumber: 400, values: { supply: '2' } });
  const snapshots = (await store.listSnapshots()).filter(s => s.blockNumber === 400);
  assert.equal(snapshots.length, 1, 'one row at that block');
  assert.deepEqual(snapshots[0].values, { supply: '2' }, 'and it is the later one');
});

test('PG06 a rollback reaches events, snapshots and checkpoints together', { skip }, async () => {
  await store.addCheckpoint({ chainId: CHAIN, blockNumber: 200, blockHash: hash(200) });
  await store.addCheckpoint({ chainId: CHAIN, blockNumber: 300, blockHash: hash(300) });
  await store.addCheckpoint({ chainId: CHAIN, blockNumber: 300, blockHash: hash(300) }); // again: no duplicate

  await store.rollbackAbove(250);
  assert.deepEqual((await store.listCheckpoints()).map(c => c.blockNumber), [200], 'checkpoints above are gone');
  assert.equal((await store.listEvents()).every(e => e.blockNumber <= 250), true, 'and events');
  assert.equal((await store.listSnapshots()).every(s => s.blockNumber <= 250), true, 'and snapshots');
  // The other chain is untouched by this chain's rollback.
  assert.equal((await other.listEvents()).length, 1);
});

test('PG07 leaves are keyed by root, tranche and allocation, and a later write replaces an earlier one', { skip }, async () => {
  const leaf = (over = {}) => ({
    rootId: 1, allocationId: 1, beneficiary: address(7), houseId: 1, asset: address(8),
    rawAmountAtoms: '1000', trancheId: 0, proof: [hash(9)], protocolId: 1, bucket: 0, ...over,
  });
  await store.putLeaves([leaf(), leaf({ allocationId: 2, rawAmountAtoms: '2000' })]);
  assert.equal((await store.listLeaves()).length, 2);

  await store.putLeaves([leaf({ rawAmountAtoms: '1500' })]);
  const stored = (await store.listLeaves()).find(l => l.allocationId === 1);
  assert.equal(stored.rawAmountAtoms, '1500', 'the same key is replaced, not duplicated');
  assert.equal((await store.listLeaves()).length, 2);
  assert.deepEqual(stored.proof, [hash(9)], 'the proof survives the round trip through jsonb');

  await assert.rejects(
    store.putLeaves([leaf({ allocationId: 3, rawAmountAtoms: '-1' })]),
    refusedByACheck,
    'a negative amount is refused by the table',
  );
  // Unlike an event's address, a leaf's beneficiary is **normalised** by the store rather than refused by the
  // table. Both are defensible and they are different, so both are pinned here rather than assumed alike.
  await store.putLeaves([leaf({ allocationId: 4, beneficiary: '0xBBBB000000000000000000000000000000000000' })]);
  const normalised = (await store.listLeaves()).find(l => l.allocationId === 4);
  assert.equal(normalised.beneficiary, '0xbbbb000000000000000000000000000000000000', 'lower-cased on the way in');
  // A vesting allocation: the same allocation id in three tranches is three leaves, not one overwritten twice.
  await store.putLeaves([0, 1, 2].map(trancheId => leaf({ allocationId: 5, trancheId, rawAmountAtoms: String(500 + trancheId) })));
  const vesting = (await store.listLeaves()).filter(l => l.allocationId === 5);
  assert.deepEqual(vesting.map(l => [l.trancheId, l.rawAmountAtoms]), [[0, '500'], [1, '501'], [2, '502']]);
});

/**
 * The test that stops this class of bug coming back: the **same script** against the in-memory store and
 * against Postgres, with both required to agree.
 *
 * It exists because they once did not. `putLeaves` replaced a row in memory and kept the first write in
 * Postgres, so a republished allocation set produced one set of proofs locally and a different one in
 * production - and every test in the repository ran against the one that was not deployed.
 */
test('PG09 the Postgres store and the in-memory store behave identically', { skip }, async () => {
  const { createMemoryStore } = await import('../../src/lib/platform/indexer.ts');
  const memory = createMemoryStore();
  const fresh = createPgStore(999);
  const { db } = await import('../../src/lib/db.ts');
  await db().execute('delete from public.platform_events where chain_id = 999');
  await db().execute('delete from public.platform_snapshots where chain_id = 999');
  await db().execute('delete from public.platform_checkpoints where chain_id = 999');
  await db().execute('delete from public.platform_cursor where chain_id = 999');
  await db().execute('delete from public.pol_leaves where chain_id = 999');

  const leafAt = (allocationId, amount) => ({
    rootId: 1, allocationId, beneficiary: address(7), houseId: 1, asset: address(8),
    rawAmountAtoms: amount, trancheId: 0, proof: [hash(9)], protocolId: 1, bucket: 0,
  });
  const script = async (s, chainId) => {
    await s.writeCursor({ chainId, blockNumber: 10, blockHash: hash(10) });
    await s.appendEvents([{ ...event({ logIndex: 0 }), chainId }, { ...event({ logIndex: 1 }), chainId }]);
    const again = await s.appendEvents([{ ...event({ logIndex: 0 }), chainId }]);
    await s.appendSnapshot({ chainId, blockNumber: 10, values: { a: '1' } });
    await s.appendSnapshot({ chainId, blockNumber: 10, values: { a: '2' } });
    await s.addCheckpoint({ chainId, blockNumber: 10, blockHash: hash(10) });
    await s.addCheckpoint({ chainId, blockNumber: 20, blockHash: hash(20) });
    await s.putLeaves([leafAt(1, '1000'), leafAt(2, '2000')]);
    await s.putLeaves([leafAt(1, '1500')]);
    await s.rollbackAbove(15);
    return {
      appendedAgain: again,
      cursor: await s.readCursor(),
      events: (await s.listEvents()).map(e => [e.blockNumber, e.logIndex, e.name]),
      snapshots: (await s.listSnapshots()).map(x => [x.blockNumber, x.values]),
      checkpoints: (await s.listCheckpoints()).map(c => c.blockNumber),
      leaves: (await s.listLeaves()).map(l => [l.allocationId, l.rawAmountAtoms, l.proof]),
    };
  };

  const fromMemory = await script(memory, 999);
  const fromPostgres = await script(fresh, 999);
  assert.deepEqual(fromPostgres, fromMemory, 'the two implementations of one port agree, field for field');
  assert.deepEqual(fromPostgres.leaves.find(l => l[0] === 1), [1, '1500', [hash(9)]], 'and put means put in both');
});

test('PG08 the schema this was applied from is the one in the repository', { skip }, async () => {
  const { db } = await import('../../src/lib/db.ts');
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../../sql/platform_ledger.sql', import.meta.url), 'utf8');
  const declared = [...sql.matchAll(/create table if not exists public\.(\w+)/g)].map(m => m[1]).sort();
  const rows = await db().execute("select tablename from pg_tables where schemaname = 'public' order by tablename");
  const present = (rows.rows ?? rows).map(r => r.tablename);
  for (const table of declared) assert.ok(present.includes(table), `${table} exists`);
  // Row-level security is on for every one of them, which is what keeps PostgREST out.
  const rls = await db().execute("select relname, relrowsecurity from pg_class where relname = any(array['platform_cursor','platform_checkpoints','platform_events','platform_snapshots','pol_leaves'])");
  for (const row of (rls.rows ?? rls)) assert.equal(row.relrowsecurity, true, `${row.relname} has row-level security`);
});
